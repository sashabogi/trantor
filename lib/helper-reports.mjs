// What a helper host still has to say to the project's orchestrator, and who says it (#17989).
import { createHash } from "node:crypto";
import { hostId, resolveHub } from "./project.mjs";
import { ensureEnrolled } from "./enroll.mjs";
import { redact } from "./scrub.mjs";
import { loadIdentity, signedPost } from "../hooks/lib/api.mjs";

const REPORT_CHARS = 8000;

// The hub never hands a session its own messages, and both sessions share one name: helpers get their own.
export const reporterName = project => `${hostId()}-helpers:${project}`;

const where = (helper, host) => [
  helper.task ? `Task: ${helper.task}` : "",
  `Worktree: ${helper.worktree || `none of its own, it works in ${host.projectDir}`}`,
  `Transcript: ${helper.transcript}`,
].filter(Boolean).join("\n");

export function finishedReport(helper, host) {
  const open = helper.reason === "background" ? "\nIt left background work running and may report again." : "";
  const head = `Helper ${helper.name} of the previous session finished. Do not start it again.\n${where(helper, host)}${open}`;
  const body = redact(helper.text).slice(0, REPORT_CHARS);
  const cut = helper.text.length > REPORT_CHARS ? "\n(cut here, the transcript has the rest)" : "";
  return { key: `${helper.agentId}:${helper.finalId}`, text: `${head}\n\nIts report:\n${body}${cut}`, short: `${head}\n\nIts report could not be sent as a message. Read the end of the transcript.` };
}

export function stoppedReport(helpers, host, why) {
  const list = helpers.map(helper => `Helper ${helper.name}\n${where(helper, host)}`).join("\n\n");
  const key = `stopped:${helpers.map(helper => `${helper.agentId}:${helper.lastMs}`).join(",")}`;
  return { key, text: `${why ? `${why} ` : ""}These helpers of the previous session stopped before they finished. Their work so far is where it says below; check it before you start one again.\n\n${list}` };
}

export function boundReport(helpers, host, hours) {
  const what = helpers.length ? "some are still not done" : "it has not ended although they are done";
  const list = helpers.map(helper => `Helper ${helper.name} (${helper.state})\n${where(helper, host)}`).join("\n\n");
  return { key: "bound", text: `The previous session has hosted its helpers for ${hours} hours and ${what}. Nothing was ended. Look at it and decide; the session is in pane ${host.pane || "unknown"}, process ${host.pid}.\n\n${list}` };
}

/** Sends as the helpers' own bus name. True once the hub has the message. */
export function busSender(host, { post = signedPost, enroll = ensureEnrolled } = {}) {
  const session = reporterName(host.project);
  const project = host.project;
  const options = { session, project };
  let enrolled = false;
  const join = async () => {
    enrolled ||= (await enroll(resolveHub(project), loadIdentity(session), project)).ok;
  };
  return {
    async present(status) {
      await join();
      await post("/register", { session, project, kind: "agent", status }, options);
    },
    leave: () => post("/unregister", { session, project }, options),
    async send({ key, text, short }) {
      await join();
      const attempt = body => post("/send", { from: session, to: host.lead, project, text: body,
        _op: `helper:${createHash("sha256").update(`${host.sessionId}:${key}:${body.length}`).digest("hex")}` }, options);
      const sent = await attempt(text);
      if (sent.ok || !short || !(sent.status >= 400 && sent.status < 500)) return sent;
      return attempt(short);
    },
  };
}
