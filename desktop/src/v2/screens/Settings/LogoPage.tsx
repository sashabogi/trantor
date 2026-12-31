import { useEffect, useId, useState } from "react";
import { changeProjectLogo, refreshProjectLogo, useProjectIcon } from "../../../shared/ProjectIcon";
import { LOGO_HUB_UPDATE_MESSAGE, ProjectLogoUnavailableError } from "../../../shared/api/projectLogo";
import { ProjectTile } from "../../ui/ProjectTile";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";

export function LogoPage({ project, projects }: { project: string; projects: string[] }) {
  const [selected, setSelected] = useState(project || projects[0] || "");
  const current = selected || project || projects[0] || "";
  return <div className="flex flex-col gap-5">
    <Select label="Logo project" value={current} onChange={e => setSelected(e.target.value)}>
      {[...new Set([project, ...projects])].filter(Boolean).map(name => <option key={name} value={name}>{name}</option>)}
    </Select>
    {current && <LogoSetting key={current} project={current} />}
  </div>;
}

export function LogoSetting({ project }: { project: string }) {
  const { logo, changeUnavailable } = useProjectIcon(project);
  const updateMessage = LOGO_HUB_UPDATE_MESSAGE;
  const updateMessageId = useId();
  useEffect(() => { void refreshProjectLogo(project); }, [project]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const change = async (automatic: boolean) => {
    setBusy(true); setError(""); setSaved(false);
    try { setSaved(await changeProjectLogo(project, automatic)); }
    catch (e) { if (!(e instanceof ProjectLogoUnavailableError)) setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <section aria-label="Logo" data-settings-control="Logo" className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-raised)] p-5">
    <div className="flex items-center gap-4">
      <ProjectTile name={project} size={64} />
      <div className="min-w-0">
        <h2 className="m-0 text-v2-lg font-semibold">Logo</h2>
        <p className="mt-1 break-words text-v2-body text-[var(--v2-muted)]">{logo ? `${logo.mode === "chosen" ? "Chosen picture" : "Found automatically"} · ${logo.source}` : "No logo found · using letters"}</p>
      </div>
    </div>
    <p className="mt-4 text-v2-body text-[var(--v2-muted)]">Trantor finds your app icon or logo. You can also put .trantor/logo.png in your project. Your picture is shared with this project’s members on every device.</p>
    <div className="mt-4 flex flex-wrap gap-2">
      <Button onClick={() => void change(false)} disabled={changeUnavailable} aria-describedby={changeUnavailable ? updateMessageId : undefined} disabledReason={busy && !changeUnavailable ? "Saving picture" : null}>Choose picture</Button>
      <Button onClick={() => void change(true)} disabled={changeUnavailable} aria-describedby={changeUnavailable ? updateMessageId : undefined} disabledReason={busy && !changeUnavailable ? "Saving picture" : null}>Back to automatic</Button>
    </div>
    {changeUnavailable && <p id={updateMessageId} role="status" className="text-v2-body">{updateMessage} Pictures found on this Mac still appear here.</p>}
    {saved && <p role="status" className="text-v2-body">Logo updated.</p>}
    {error && <p role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</p>}
  </section>;
}
