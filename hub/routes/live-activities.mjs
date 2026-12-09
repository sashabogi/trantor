/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: Validate token and activity ID types at the HTTP JSON boundary. */
export async function routeLiveActivities({ req, res, P, auth, ctx }) {
  if (req.method !== "POST" || !["/device/live-activity/register", "/device/live-activity/unregister"].includes(P)) return false;
  const { state, body, json, liveActivities } = ctx;
  const identity = state.identities[auth?.pubkey];
  if (!auth?.identity || !identity || identity.revoked) return json(res, 401, { error: "signed identity required" });
  const b = await body(req);
  if (!b || typeof b !== "object" || typeof b.activityId !== "string" || typeof b.pushToken !== "string" || Object.keys(b).some(key => !["activityId", "pushToken", "schemaVersion"].includes(key)) ||
    !/^[\w.-]{1,200}$/.test(b.activityId || "") || !/^[a-fA-F0-9]{32,512}$/.test(b.pushToken || "")) {
    return json(res, 400, { error: "activityId and hexadecimal pushToken required; unsupported fields refused" });
  }
  const token = b.pushToken.toLowerCase();
  if (P.endsWith("/unregister")) {
    liveActivities.unregister(auth.pubkey, b.activityId, token);
    return json(res, 200, { ok: true, activityId: b.activityId });
  }
  if (b.schemaVersion !== 1) return json(res, 400, { error: "schemaVersion must be 1" });
  const device = state.devices.find(row => row.pubkey === auth.pubkey);
  if (!device || !liveActivities.configured) return json(res, 409, { error: "registered device and configured APNs required" });
  const accepted = await liveActivities.register(device, b.activityId, token);
  if (!accepted) return json(res, 409, { error: "activity token belongs to another registration" });
  return json(res, 200, { ok: true, activityId: b.activityId });
}
