// Shared by desktop branding and the peer read consumed by the phone.
export function seatUsageProvider({ session = "", llm = "", agent = "" }) {
  const raw = (llm || agent || session.split(":")[0]).toLowerCase().trim();
  const base = raw.replace(/-\d+$/, "");
  switch (base) {
    case "glm (z.ai)": case "z.ai": case "zai": case "zhipu": case "zai-coding-plan": return "glm";
    case "moonshot": return "kimi";
    default: return base;
  }
}
