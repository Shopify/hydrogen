// Changelog lines with the changeset's summary only. The default, @changesets/cli/changelog, prefixes
// each line with the commit that added the changeset. Releases are versioned before the changes reach
// this repository, so those hashes wouldn't resolve here or from npm.
// Otherwise the same output as @changesets/changelog-git.

const changelogFunctions = {
  getReleaseLine: async (changeset) => {
    const [firstLine, ...futureLines] = changeset.summary.split("\n").map((l) => l.trimEnd());
    let returnVal = `- ${firstLine}`;
    if (futureLines.length > 0) returnVal += `\n${futureLines.map((l) => `  ${l}`).join("\n")}`;
    return returnVal;
  },
  getDependencyReleaseLine: async (_changesets, dependenciesUpdated) => {
    if (dependenciesUpdated.length === 0) return "";
    const updatedDependenciesList = dependenciesUpdated.map(
      (dependency) => `  - ${dependency.name}@${dependency.newVersion}`,
    );
    return ["- Updated dependencies", ...updatedDependenciesList].join("\n");
  },
};

export default changelogFunctions;
