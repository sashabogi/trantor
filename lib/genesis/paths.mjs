export const literalPattern = path => '/' + path.replace(/[\\*?[\]#! ]/g, '\\$&');
export const sensitivePath = path => path.split('/').some(part => {
  if (/^\.env\.(?:example|sample)$/i.test(part)) return false;
  return /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|passwords?(?:\..*)?|secrets?(?:\..*)?)$/i.test(part) || /\.(?:pem|key|p12|pfx|keystore)$/i.test(part);
});
export function underDirectory(path, directories) {
  for (let current = path; current; current = current.slice(0, Math.max(0, current.lastIndexOf('/')))) {
    if (directories.has(current)) return true;
  }
  return false;
}
