import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";

export type StopConfirmProps = { name: string; detail: string; busy: boolean; onStop: () => void; onCancel: () => void };

export function StopConfirm({ name, detail, busy, onStop, onCancel }: StopConfirmProps) {
  return <Dialog title={`Stop ${name}?`} description={`${detail}.`} destructive size="small" onClose={onCancel}
    footer={<><Button data-dialog-cancel onClick={onCancel}>Cancel</Button>
      <Button variant="danger-confirm" busy={busy} onClick={onStop}>Stop {name}</Button></>}>
    <p className="m-0 text-v2-base">This stops the running seat. You can start a seat again from Agents.</p>
  </Dialog>;
}
