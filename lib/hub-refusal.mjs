/// The hub answered no. Its body is an explanation, never data, so it travels as an error with the status.
export class HubRefusal extends Error {
  constructor(path, status, body) {
    super(`the hub refused ${path.split("?")[0]}: ${body?.error || `status ${status}`}`);
    this.status = status;
  }
}
