// Probe Apple's developer tools before invoking its Git launcher, which can open a dialog.
export const gitProbe = `
git_works() {
  if [ "$(uname -s)" = Darwin ]; then
    case "$(command -v git)" in /usr/bin/git|/bin/git)
      developer=$(xcode-select -p 2>/dev/null) || return 1
      [ -x "$developer/usr/bin/git" ] || return 1
      ;;
    esac
  fi
  git --version
}
git_install_command() {
  if [ "$(uname -s)" = Darwin ]; then printf 'xcode-select --install'; return; fi
  distro=; family=
  if [ -r /etc/os-release ]; then
    distro=$(sed -n 's/^ID=//p' /etc/os-release | tr -d '\"')
    family=$(sed -n 's/^ID_LIKE=//p' /etc/os-release | tr -d '\"')
  fi
  case " $distro $family " in
    (*debian*|*ubuntu*) printf 'sudo apt-get install git';;
    (*fedora*|*rhel*|*centos*) printf 'sudo dnf install git';;
    (*alpine*) printf 'sudo apk add git';;
    (*arch*) printf 'sudo pacman -S git';;
    (*suse*) printf 'sudo zypper install git';;
    (*) printf 'Install the git package with this Linux distribution’s package manager';;
  esac
}
`;
export const gitScript = `set -eu
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
${gitProbe}
if git_works >/dev/null 2>&1; then echo unchanged; exit 0; fi
if [ "$(uname -s)" = Darwin ]; then
  echo 'Git is missing on this Mac. On that Mac, open Terminal, run xcode-select --install and click Install. Then try again.' >&2
else
  printf 'Git is missing on this Linux machine. On that machine, run %s. Then try again.\\n' "$(git_install_command)" >&2
fi
exit 1
`;
