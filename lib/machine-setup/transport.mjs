import { spawn } from "node:child_process";
import { machineSshArgs } from "../machine-ssh-config.mjs";
import { shellQuote as quote } from "../../bin/crew/core.mjs";

export async function runCommand(command, args, { input, timeout = 600_000, cwd, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", errorOutput = "", overflow = false, timedOut = false;
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    child.stdout.on("data", data => { output += data; if (output.length > 2 * 1024 * 1024) { overflow = true; kill(); } });
    child.stderr.on("data", data => { errorOutput = (errorOutput + data).slice(-8192); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0 || timedOut || overflow) {
        const error = new Error(timedOut ? "The step exceeded its time limit." : overflow ? "The step returned too much output." : `${command} exited ${code}.`);
        error.connectionLost = command === "ssh" && code === 255 && !/HOST IDENTIFICATION|Host key verification|Permission denied/i.test(errorOutput);
        error.diagnostic = errorOutput;
        reject(error);
      } else resolve(output.trim());
    });
    child.stdin.on("error", () => {}); child.stdin.end(input);
  });
}
export function sshOptions(route, config, env) {
  const args = machineSshArgs(route, [], { config, env });
  if (args.length !== 2 || args[0] !== "-F") throw new Error("Setup needs a managed SSH route. Invite this computer first.");
  return [...args, "-T", ...["BatchMode=yes", "ConnectTimeout=10", "ConnectionAttempts=1", "ServerAliveInterval=5", "ServerAliveCountMax=2", "StrictHostKeyChecking=yes"].flatMap(value => ["-o", value])];
}
export function guardedScript(script, timeout, lockName = "step") {
  if (!/^[a-z-]+$/.test(lockName)) throw new Error("Invalid setup lock name.");
  // The remote deadline survives a lost SSH connection; a retry waits for the same step's lock.
  return `export PATH="$HOME/.local/share/trantor-machine/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"
node <<'TRANTOR_STEP'
const {spawn} = require('node:child_process'), fs = require('node:fs'), path = require('node:path');
const directory = path.join(process.env.HOME, '.local/share/trantor-machine/locks');
fs.mkdirSync(directory, {recursive:true, mode:0o700});
const lock = path.join(directory, ${JSON.stringify(lockName + ".lock")}), started = Date.now();
let child, owns = false;
const cleanup = () => { if(owns) { fs.rmSync(lock, {force:true}); owns=false; } };
const kill = () => { if(child) { try {process.kill(-child.pid, 'SIGKILL');} catch {} } };
for(const signal of ['SIGTERM','SIGHUP','SIGINT']) process.once(signal,()=>{kill();cleanup();process.exit(1);});
(async()=>{
  while(!owns) {
    try {
      const fd=fs.openSync(lock,'wx',0o600); fs.writeFileSync(fd,String(process.pid)); fs.closeSync(fd); owns=true;
    } catch(error) {
      if(error.code!=='EEXIST')throw error;
      try {
        const pid=Number(fs.readFileSync(lock,'utf8'));
        if(pid>1) { try {process.kill(pid,0);} catch(error) {if(error.code==='ESRCH')fs.rmSync(lock,{force:true});} }
        else if(Date.now()-fs.statSync(lock).mtimeMs>5000)fs.rmSync(lock,{force:true});
      } catch(error) {if(error.code!=='ENOENT')throw error;}
      if(Date.now()-started>${timeout})throw new Error('Another setup step did not finish within its limit.');
      await new Promise(resolve=>setTimeout(resolve,250));
    }
  }
  child = spawn('/bin/sh', ['-s'], {detached:true, stdio:['pipe', 'inherit', 'inherit']});
  const timer = setTimeout(kill, Math.max(1,${timeout}-(Date.now()-started)));
  child.once('error', () => {clearTimeout(timer);cleanup();process.exitCode=1;});
  child.once('exit', code => {clearTimeout(timer);cleanup();process.exitCode=code ?? 1;});
  child.stdin.on('error', () => {});
  child.stdin.end(${JSON.stringify(script)});
})().catch(error=>{kill();cleanup();console.error(error.message);process.exitCode=1;});
TRANTOR_STEP
`;
}
export function gitSshCommand(options) { return ["ssh", ...options].map(quote).join(" "); }
