import {execSync, ExecSyncOptionsWithBufferEncoding} from 'child_process';
import fs, {rmSync} from 'fs';
import {applyRecipe} from './apply';
import {
  TEMPLATE_PATH,
  COOKBOOK_PATH,
  LLMS_PATH,
  REPO_ROOT,
  RENDER_FILENAME_GITHUB,
} from './constants';
import {loadRecipe, Recipe} from './recipe';
import path from 'path';
import YAML from 'yaml';
import {ZodError} from 'zod';
import {withResolvedCatalog} from './workspace';

export type ValidationError = {
  validator: string;
  message: string;
  location?: string;
  lineNumber?: number;
};

export type ValidationResult = {
  valid: boolean;
  errors: ValidationError[];
};

function getYamlNode(yamlPath: string, errorPath: (string | number)[]): any {
  try {
    const content = fs.readFileSync(yamlPath, 'utf8');
    const doc = YAML.parseDocument(content, {keepSourceTokens: true});

    let node: any = doc.contents;

    for (let i = 0; i < errorPath.length; i++) {
      const segment = errorPath[i];

      if (node == null) return null;

      if (typeof segment === 'number' && Array.isArray(node?.items)) {
        node = node.items[segment];
      } else if (
        typeof segment === 'string' &&
        typeof node?.get === 'function'
      ) {
        node = node.get(segment, true);
      } else {
        return null;
      }
    }

    return node;
  } catch {
    return null;
  }
}

export function getYamlLineNumber(
  yamlPath: string,
  errorPath: (string | number)[],
): number | null {
  try {
    const content = fs.readFileSync(yamlPath, 'utf8');
    const node = getYamlNode(yamlPath, errorPath);

    if (node?.range?.[0] != null) {
      const lineNumber = content.substring(0, node.range[0]).split('\n').length;
      return lineNumber;
    }

    return null;
  } catch {
    return null;
  }
}

function getYamlValue(
  yamlPath: string,
  errorPath: (string | number)[],
): string | null {
  try {
    const node = getYamlNode(yamlPath, errorPath);
    if (node == null) return null;

    const value = node.toJSON();
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

export function formatValidationError(err: ValidationError): string {
  const linePrefix = err.lineNumber
    ? `recipe.yaml:${err.lineNumber}`.padEnd(20)
    : ''.padEnd(20);
  const locationStr = err.location ? err.location.padEnd(30) : '';
  const message = `${err.validator}: ${err.message}`;
  return `${linePrefix}${locationStr}${message}`;
}

export function printValidationErrors(
  recipeName: string,
  errors: ValidationError[],
): void {
  console.error(`\n❌ Recipe '${recipeName}' - ${errors.length} error(s):\n`);

  const sortedErrors = errors.sort((a, b) => {
    if (a.lineNumber && b.lineNumber) return a.lineNumber - b.lineNumber;
    if (a.lineNumber) return -1;
    if (b.lineNumber) return 1;
    return 0;
  });

  sortedErrors.forEach((err) => {
    console.error(formatValidationError(err));
  });

  console.error('');
}

export function handleZodErrorFromLoadRecipe(
  error: ZodError,
  recipeName: string,
  recipeYamlPath: string,
): void {
  const errors: ValidationError[] = error.issues.map((issue) => {
    const issuePath = issue.path as (string | number)[];
    const lineNumber = getYamlLineNumber(recipeYamlPath, issuePath);
    const actualValue = getYamlValue(recipeYamlPath, issuePath);

    let message = issue.message;
    if (actualValue !== null) {
      message = `${issue.message} (actual value: ${actualValue})`;
    }

    return {
      validator: 'RecipeSchema',
      message,
      location: issue.path.join('.'),
      lineNumber: lineNumber ?? undefined,
    };
  });

  printValidationErrors(recipeName, errors);
  console.error(`❌ Recipe '${recipeName}' is invalid\n`);
}

export function validateStepDescriptions(recipe: Recipe): ValidationResult {
  console.log(`- 📝 Checking step descriptions…`);

  const errors: ValidationError[] = [];

  for (let i = 0; i < recipe.steps.length; i++) {
    const step = recipe.steps[i];
    const stepNum = step.step;

    if (step.description === null) {
      errors.push({
        validator: 'validateStepDescriptions',
        message: `Step ${stepNum} (${step.name}) has null description. Please provide a description for this step.`,
        location: `steps[${i}].description`,
      });
    }

    if (step.description === '') {
      errors.push({
        validator: 'validateStepDescriptions',
        message: `Step ${stepNum} (${step.name}) has empty description. Please provide a description for this step.`,
        location: `steps[${i}].description`,
      });
    }
  }

  return {valid: errors.length === 0, errors};
}

export function validateStepNames(recipe: Recipe): ValidationResult {
  console.log(`- 🔢 Checking step names…`);

  const errors: ValidationError[] = [];
  const seenNormalizedSteps = new Map<string, number>();

  function normalizeStep(stepValue: string): string {
    const isSubstep = stepValue.includes('.');
    const expanded = isSubstep ? stepValue : `${stepValue}.0`;
    return expanded
      .split('.')
      .map((v) => parseInt(v, 10).toString().padStart(4, '0'))
      .join('.');
  }

  for (let i = 0; i < recipe.steps.length; i++) {
    const step = recipe.steps[i];
    const normalized = normalizeStep(step.step);

    if (seenNormalizedSteps.has(normalized)) {
      const isSubstepDuplicate = step.step.includes('.');
      const message = isSubstepDuplicate
        ? `Duplicate step number "${step.step}". Each step must have a unique step number.`
        : `Duplicate step number "${step.step}". Use substeps (e.g., "${step.step}.1", "${step.step}.2") to organize related changes under step ${step.step}.`;

      errors.push({
        validator: 'validateStepNames',
        message,
        location: `steps[${i}].step`,
      });
    } else {
      seenNormalizedSteps.set(normalized, i);
    }
  }

  return {valid: errors.length === 0, errors};
}

export function validatePatchFiles(
  recipeName: string,
  recipe: Recipe,
): ValidationResult {
  console.log(`- 🩹 Checking patch files…`);

  const errors: ValidationError[] = [];
  const recipeDir = path.join(COOKBOOK_PATH, 'recipes', recipeName);
  const patchesDir = path.join(recipeDir, 'patches');
  const referencedPatches = new Set<string>();

  for (let i = 0; i < recipe.steps.length; i++) {
    const diffs = recipe.steps[i].diffs;
    if (!diffs) continue;

    for (let j = 0; j < diffs.length; j++) {
      const diff = diffs[j];
      referencedPatches.add(diff.patchFile);

      const patchPath = path.join(patchesDir, diff.patchFile);
      if (!fs.existsSync(patchPath)) {
        errors.push({
          validator: 'validatePatchFiles',
          message: `Patch file not found: ${diff.patchFile}`,
          location: `steps[${i}].diffs[${j}].patchFile`,
        });
      }
    }
  }

  if (fs.existsSync(patchesDir)) {
    const fsPatchEntries = fs.readdirSync(patchesDir, {withFileTypes: true});
    for (let i = 0; i < fsPatchEntries.length; i++) {
      const entry = fsPatchEntries[i];
      if (!entry.isFile()) continue;

      if (!referencedPatches.has(entry.name)) {
        errors.push({
          validator: 'validatePatchFiles',
          message: `Orphaned patch file not referenced in recipe: ${entry.name}`,
          location: `patches/${entry.name}`,
        });
      }
    }
  }

  return {valid: errors.length === 0, errors};
}

export function validateIngredientFiles(
  recipeName: string,
  recipe: Recipe,
): ValidationResult {
  console.log(`- 🍱 Checking ingredient files…`);

  const errors: ValidationError[] = [];
  const recipeDir = path.join(COOKBOOK_PATH, 'recipes', recipeName);
  const ingredientsDir = path.join(recipeDir, 'ingredients');
  const referencedIngredients = new Set<string>();

  for (let i = 0; i < recipe.ingredients.length; i++) {
    const ingredient = recipe.ingredients[i];
    const ingredientPath = path.join(ingredientsDir, ingredient.path);

    if (!fs.existsSync(ingredientPath)) {
      errors.push({
        validator: 'validateIngredientFiles',
        message: `Ingredient file not found: ${ingredient.path}`,
        location: `ingredients[${i}].path`,
      });
    }

    referencedIngredients.add(ingredient.path);
  }

  if (fs.existsSync(ingredientsDir)) {
    const fsIngredientEntries = fs.readdirSync(ingredientsDir, {
      recursive: true,
      withFileTypes: true,
    });

    for (let i = 0; i < fsIngredientEntries.length; i++) {
      const entry = fsIngredientEntries[i];
      if (!entry.isFile()) continue;

      const entryParentPath = entry.parentPath ?? entry.path;
      const relativePath = path
        .join(entryParentPath, entry.name)
        .replace(ingredientsDir + path.sep, '')
        .replace(/\\/g, '/');

      if (!referencedIngredients.has(relativePath)) {
        errors.push({
          validator: 'validateIngredientFiles',
          message: `Orphaned ingredient file not referenced in recipe: ${relativePath}`,
          location: `ingredients/${relativePath}`,
        });
      }
    }
  }

  return {valid: errors.length === 0, errors};
}

export function validateReadmeExists(recipeName: string): ValidationResult {
  console.log(`- 📖 Checking README.md exists…`);

  const errors: ValidationError[] = [];
  const recipeDir = path.join(COOKBOOK_PATH, 'recipes', recipeName);
  const readmePath = path.join(recipeDir, RENDER_FILENAME_GITHUB);

  if (!fs.existsSync(readmePath)) {
    errors.push({
      validator: 'validateReadmeExists',
      message: `README.md not found. Run: pnpm run cookbook render ${recipeName}`,
      location: RENDER_FILENAME_GITHUB,
    });
  }

  return {valid: errors.length === 0, errors};
}

export function validateLlmPromptExists(recipeName: string): ValidationResult {
  console.log(`- 🤖 Checking LLM prompt exists…`);

  const errors: ValidationError[] = [];
  const promptPath = path.join(LLMS_PATH, `${recipeName}.prompt.md`);

  if (!fs.existsSync(promptPath)) {
    errors.push({
      validator: 'validateLlmPromptExists',
      message: `LLM prompt file not found at llms/${recipeName}.prompt.md. Run: pnpm run cookbook render ${recipeName}`,
      location: `llms/${recipeName}.prompt.md`,
    });
  }

  return {valid: errors.length === 0, errors};
}

export function validateRecipe(params: {
  recipeTitle: string;
  hydrogenPackagesVersion?: string;
}): boolean {
  const start = Date.now();

  const {recipeTitle, hydrogenPackagesVersion} = params;
  const recipeDir = path.join(COOKBOOK_PATH, 'recipes', recipeTitle);
  const recipeYamlPath = path.join(recipeDir, 'recipe.yaml');
  const allErrors: ValidationError[] = [];

  try {
    let recipe: Recipe | null = null;
    try {
      recipe = loadRecipe({directory: recipeDir});
    } catch (error) {
      if (error instanceof ZodError) {
        error.issues.forEach((issue) => {
          const issuePath = issue.path as (string | number)[];
          const lineNumber = getYamlLineNumber(recipeYamlPath, issuePath);
          const actualValue = getYamlValue(recipeYamlPath, issuePath);

          let message = issue.message;
          if (actualValue !== null) {
            message = `${issue.message} (actual value: ${actualValue})`;
          }

          allErrors.push({
            validator: 'RecipeSchema',
            message,
            location: issue.path.join('.'),
            lineNumber: lineNumber ?? undefined,
          });
        });
      } else {
        throw error;
      }
    }

    const preFlightResults = [
      ...(recipe
        ? [
            validateStepNames(recipe),
            validateStepDescriptions(recipe),
            validatePatchFiles(recipeTitle, recipe),
            validateIngredientFiles(recipeTitle, recipe),
          ]
        : []),
      validateReadmeExists(recipeTitle),
      validateLlmPromptExists(recipeTitle),
    ];

    allErrors.push(...preFlightResults.flatMap((r) => r.errors));

    if (allErrors.length > 0) {
      const errorsWithLines = allErrors.map((err) => {
        if (err.lineNumber) return err;
        if (!err.location) return err;

        const pathSegments = err.location
          .replace(/\[/g, '.')
          .replace(/\]/g, '')
          .split('.')
          .filter(Boolean);

        const lineNumber = getYamlLineNumber(recipeYamlPath, pathSegments);
        return {...err, lineNumber: lineNumber ?? undefined};
      });

      printValidationErrors(recipeTitle, errorsWithLines);
      return false;
    }

    // Apply the recipe before resolving `workspace:` and `catalog:` references:
    // the patches are made against the committed template, so a hunk with one
    // of those lines as context fails to apply to the resolved file.
    console.log(`- 🧑‍🍳 Applying recipe '${recipeTitle}'`);
    applyRecipe({
      recipeTitle,
    });

    try {
      const conflictFiles = execSync(
        `find ${TEMPLATE_PATH} -name "*.orig" -o -name "*.rej"`,
        {
          encoding: 'utf-8',
          stdio: 'pipe',
        },
      )
        .trim()
        .split('\n')
        .filter(Boolean);

      if (conflictFiles.length > 0) {
        console.error(`\n❌ Conflict files detected in template directory:`);
        conflictFiles.forEach((file) => {
          console.error(`   - ${file}`);
        });
        console.error(
          `\nThese files will cause TypeScript errors during validation.`,
        );
        console.error(
          `Please resolve patch conflicts before running validation.`,
        );
        return false;
      }
    } catch (e) {
      // Ignore errors from find command (e.g., if template directory doesn't exist).
      // This is an optional safety check; subsequent validation commands (typecheck, build) will catch any real issues.
    }

    const packageManager = getPackageManager();

    const runValidationCommands = () => {
      const validationCommands: Command[] = [
        ...(hydrogenPackagesVersion != null
          ? [installHydrogenPackages(hydrogenPackagesVersion, packageManager)]
          : []),
        installDependencies(packageManager),
        runCodegen(packageManager),
        runTypecheck(packageManager),
        buildSkeleton(packageManager),
      ];

      for (const {command, options} of validationCommands) {
        console.log(`- 🔬 Running ${command}…`);
        try {
          const result = execSync(command, options);
          if (process.env.VERBOSE) {
            console.log(result.toString());
          }
        } catch (error: any) {
          console.log(`❌ Command failed: ${command}`);
          if (error.stdout) {
            console.log('❌ === Command stdout ===');
            const stdout = Buffer.isBuffer(error.stdout)
              ? error.stdout.toString('utf-8')
              : error.stdout.toString();
            console.log(stdout);
            console.log('❌ === End stdout ===');
          }
          if (error.stderr) {
            console.log('❌ === Command stderr ===');
            const stderr = Buffer.isBuffer(error.stderr)
              ? error.stderr.toString('utf-8')
              : error.stderr.toString();
            console.log(stderr);
            console.log('❌ === End stderr ===');
          }
          throw error;
        }
      }

      return true;
    };

    // pnpm resolves `workspace:` and `catalog:` protocols natively; rewriting
    // `workspace:*` to a version breaks validation on release PRs before the
    // bumped version is published to npm.
    const validationResult =
      packageManager === 'pnpm'
        ? runValidationCommands()
        : withResolvedCatalog(runValidationCommands);

    if (!validationResult) return false;

    const duration = Date.now() - start;
    console.log(`\n✅ Recipe '${recipeTitle}' is valid (${duration}ms)`);

    return true;
  } catch (error) {
    if (!(error instanceof ZodError)) {
      console.error(error);
    }
    return false;
  } finally {
    // rewind the changes to the template directory
    execSync(`git checkout -- .`, {cwd: TEMPLATE_PATH});
  }
}

type Command = {
  command: string;
  options: ExecSyncOptionsWithBufferEncoding;
};

type PackageManager = 'npm' | 'pnpm';

function getPackageManager(): PackageManager {
  try {
    const packageJsonPath = path.join(REPO_ROOT, 'package.json');
    const packageJson = JSON.parse(
      fs.readFileSync(packageJsonPath, 'utf-8'),
    ) as {
      packageManager?: string;
    };

    if (packageJson.packageManager?.startsWith('pnpm')) {
      return 'pnpm';
    }
  } catch {
    // Fall back to npm if package manager metadata is unavailable.
  }

  return 'npm';
}

function runScriptCommand(
  script: string,
  packageManager: PackageManager,
): string {
  if (packageManager === 'pnpm') {
    return `pnpm run ${script}`;
  }

  return `npm run ${script}`;
}

function installDependencies(packageManager: PackageManager): Command {
  return {
    // Recipes can add or update dependencies in templates/skeleton/package.json,
    // so the manifest may not match the committed lockfile; pnpm defaults to a
    // frozen lockfile in CI and would refuse to install.
    command:
      packageManager === 'pnpm'
        ? 'pnpm install --no-frozen-lockfile'
        : 'npm install',
    options: {cwd: TEMPLATE_PATH, encoding: 'buffer'},
  };
}

function runCodegen(packageManager: PackageManager): Command {
  return {
    command: runScriptCommand('codegen', packageManager),
    options: {cwd: TEMPLATE_PATH, encoding: 'buffer'},
  };
}

function runTypecheck(packageManager: PackageManager): Command {
  return {
    command: runScriptCommand('typecheck', packageManager),
    options: {cwd: TEMPLATE_PATH, encoding: 'buffer'},
  };
}

function buildSkeleton(packageManager: PackageManager): Command {
  return {
    command: runScriptCommand('build', packageManager),
    options: {cwd: TEMPLATE_PATH, encoding: 'buffer'},
  };
}

function installHydrogenPackages(
  version: string,
  packageManager: PackageManager,
): Command {
  rmSync(path.join(TEMPLATE_PATH, 'package-lock.json'), {force: true});
  rmSync(path.join(TEMPLATE_PATH, 'pnpm-lock.yaml'), {force: true});
  const packages = [
    'https://registry.npmjs.org/@shopify/cli-hydrogen/-/cli-hydrogen',
    'https://registry.npmjs.org/@shopify/hydrogen/-/hydrogen',
    'https://registry.npmjs.org/@shopify/remix-oxygen/-/remix-oxygen',
  ];

  const packageTarballs = packages.map((p) => `${p}-${version}.tgz`).join(' ');

  return {
    command:
      packageManager === 'pnpm'
        ? `pnpm add ${packageTarballs}`
        : `npm install ${packageTarballs}`,
    options: {cwd: TEMPLATE_PATH, encoding: 'buffer'},
  };
}
