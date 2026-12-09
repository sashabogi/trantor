import { cardRefs, hasContractText } from "./turn-policy.mjs";

function isWorkRequest(message, messages) {
  return message && message.from !== message.to && message.to !== "all" && message.wake !== false
    && message.kind !== "receipt" && message.kind !== "status" && message.kind !== "delivery"
    && (!message.re || message.kind === "contract" || hasContractText(message.text)
      || !messages.some(candidate => candidate.id === Number(message.re)
        && (candidate.kind === "receipt" || candidate.kind === "delivery")));
}

export function replyContract(message, messages) {
  const matches = candidate => candidate.from === message.to && candidate.to === message.from
    && candidate.id < message.id && isWorkRequest(candidate, messages);
  if (message.re) return messages.find(candidate => candidate.id === Number(message.re) && matches(candidate));
  const refs = cardRefs(message.text);
  if (!refs.length) return undefined;
  return messages.findLast(candidate => matches(candidate) && cardRefs(candidate.text).some(id => refs.includes(id)));
}

// #14926: explicit card outcomes and asks are deliveries, even if a seat labels its report context.
function reportsOutcome(message) {
  return message.kind === "ask" || /^[ \t]*(?:[-*][ \t]+)?(?:card[ \t]+)?#\d{1,7}\b[ \t]*(?::|—|-)?[ \t]*(?:(?:is|was|moved to|moved|in|→)[ \t]+)?(?:done|testing|failed|blocked)\b/im.test(message.text);
}

function hasWakingReport(message, contract, messages) {
  return messages.some(candidate => candidate.id > contract.id && candidate.id < message.id
    && candidate.from === message.from && candidate.to === message.to && candidate.wake !== false
    && candidate.kind !== "receipt" && candidate.kind !== "status" && candidate.kind !== "ask"
    && replyContract(candidate, messages)?.id === contract.id);
}

export function stampContractDelivery(message, messages) {
  const contract = replyContract(message, messages);
  if (!contract) return;
  if (message.kind === "receipt") {
    if (hasWakingReport(message, contract, messages)) message.wake = false;
  } else if (message.kind !== "status" && reportsOutcome(message)) {
    delete message.wake;
    message.re = contract.id;
    if (!message.kind) message.kind = "delivery";
  }
}

export function isContractDelivery(message, messages) {
  if (message.wake === false || message.kind === "status") return false;
  const contract = replyContract(message, messages);
  if (!contract) return false;
  return message.kind !== "receipt" || !hasWakingReport(message, contract, messages);
}
