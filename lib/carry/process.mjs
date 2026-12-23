// #17754: a reusable thread holds each writer behind a pipe until its identity is durable.
import {spawn, spawnSync} from 'node:child_process';
import {MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData} from 'node:worker_threads';
import {recordChild} from './journal.mjs';
let bridge;
function receive(port, signal, timeout) {
  const end = Date.now() + timeout;
  for (;;) {
    const version = Atomics.load(signal, 0), row = receiveMessageOnPort(port);
    if (row) return row.message;
    if (Date.now() >= end) {
      bridge.worker.terminate();
      bridge = null;
      throw Object.assign(new Error('carry Git worker did not answer; recover before continuing'), {writerUncertain: true});
    }
    Atomics.wait(signal, 0, version, end - Date.now());
  }
}
function channel() {
  if (bridge) return bridge;
  const {port1, port2} = new MessageChannel(), signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {workerData: {carryGit: true, port: port2, signal},
    transferList: [port2], execArgv: []});
  worker.on('error', () => { if (bridge?.worker === worker) bridge = null; });
  worker.unref();
  port1.unref();
  return bridge = {port: port1, signal, worker};
}
export const gitProcess = {spawnSync(command, args, options) {
  if (!options.journal) return spawnSync(command, args, options);
  const {port, signal} = channel(), {journal, ...settings} = options;
  port.postMessage({command, args, options: settings});
  const first = receive(port, signal, options.timeout + 2000);
  if (!first.pid) return first;
  let failure;
  try { recordChild(journal, first.pid, options.env); } catch (error) { failure = error; }
  port.postMessage(!failure);
  const result = receive(port, signal, options.timeout + 2000);
  if (failure) throw failure;
  for (const key of ['stdout', 'stderr']) if (result[key]) result[key] = Buffer.from(result[key]);
  return result;
}};
if (!isMainThread && workerData?.carryGit) {
  const {port, signal} = workerData, send = value => {
    port.postMessage(value);
    Atomics.add(signal, 0, 1);
    Atomics.notify(signal, 0);
  };
  port.on('message', request => {
    if (request === true || request === false) return;
    const {command, args, options} = request;
    const {input, timeout, maxBuffer, ...settings} = options;
    const child = spawn('/bin/sh', ['-c', 'read -r go <&3 && [ "$go" = go ] && exec "$@"', 'carry-git', command, ...args],
      {...settings, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe']});
    const stdout = [], stderr = [];
    let error, size = 0;
    const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } };
    const timer = setTimeout(() => {
      error = {code: 'ETIMEDOUT'};
      stop();
    }, timeout);
    child.on('error', value => { error = {code: value.code, message: value.message}; });
    child.stdin.on('error', () => {});
    child.stdio[3].on('error', () => {});
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) stream.on('data', data => {
      chunks.push(data);
      size += data.length;
      if (size > maxBuffer) {
        error = {code: 'ENOBUFS', message: 'Git output exceeds limit'};
        stop();
      }
    });
    child.on('close', (status, sig) => {
      clearTimeout(timer);
      send({status, signal: sig, error, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr)});
    });
    if (!child.pid) return;
    send({pid: child.pid});
    port.once('message', go => {
      child.stdio[3].end(go ? 'go\n' : 'stop\n');
      child.stdin.end(input);
    });
  });
}
