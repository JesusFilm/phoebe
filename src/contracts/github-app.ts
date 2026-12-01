/** What the operator asks for: the App's name and whose it will be. */
export type GithubAppRequest = {
  /** The user or organisation that will own the App, which is the repositories' owner. */
  owner: string;
  /** GitHub App names are unique across GitHub, so this is the operator's to pick. */
  name: string;
};

/** The App, once GitHub has it. */
export type GithubAppCreated = {
  /** The numeric id, as `GH_APP_ID` now holds it. */
  id: string;
  /** The slug GitHub gave the name. */
  slug: string;
  name: string;
  owner: string;
  /** The App's page on GitHub. */
  htmlUrl: string;
  /** Where the operator installs it on the repositories Phoebe serves. */
  installUrl: string;
  /** The deployment `.env` the id and key were written into. */
  envFile: string;
};
