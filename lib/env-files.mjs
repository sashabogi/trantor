// #17738: which files are env files by their name. They hold what belongs to one machine, so they never travel.
const WORDS = "local|dev\\w*|prod\\w*|stag\\w*|test\\w*|qa|uat|ci|live|preview|docker|private|secrets?|shared|defaults?|overrides?" +
  "|vars|list|file|txt|bak|backup|old|orig|\\d+";
const TEMPLATE = /^\.?env[._-](?:example|sample|template)$/i;
// .env, .env.local and prod.env, also as the name of a folder. The same place knows the files of a few tools.
const DOTTED = /^(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$)|secrets\.ya?ml$)|\.(?:env|tfstate|tfvars)(?:\.|$)/i;
// env.local, env-prod.bak, env.list, .flaskenv, .env_prod. Source such as env.ts is not an env file.
const PLAIN = new RegExp(`^(?:\\.env[_~-].*|\\.[a-z]*env|\\.?envfile|(?:dot)?env(?:[._-](?:${WORDS}))*~?)$`, "i");

export const ENV_REASON = "environment files stay on this machine";
export function isEnvFile(path) {
  const parts = path.split("/"), name = parts.at(-1);
  return parts.some(part => !TEMPLATE.test(part) && DOTTED.test(part)) || (PLAIN.test(name) && !TEMPLATE.test(name));
}
