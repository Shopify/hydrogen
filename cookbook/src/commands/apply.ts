import {CommandModule} from 'yargs';
import {applyRecipe} from '../lib/apply';

type ApplyArgs = {
  recipe: string;
  template?: string;
};

export const apply: CommandModule<{}, ApplyArgs> = {
  command: 'apply',
  describe: 'Apply a recipe to the current project',
  builder: {
    recipe: {
      type: 'string',
      description: 'The name of the recipe to apply',
      required: true,
    },
    template: {
      type: 'string',
      description:
        'Path to template directory (defaults to templates/skeleton)',
      required: false,
    },
  },
  handler,
};

// Recipe patches are made against the committed template, so they apply to the
// `workspace:` and `catalog:` references as they are. Resolving them first
// breaks every hunk that has one of those lines as context.
function handler(args: ApplyArgs) {
  applyRecipe({
    recipeTitle: args.recipe,
    templatePath: args.template,
  });
}
