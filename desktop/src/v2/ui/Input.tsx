import { useId, type ComponentPropsWithRef, type ReactNode } from "react";
import "./appearance.css";

type FieldProps = { label: string; description?: ReactNode; error?: string | null; optional?: boolean; size?: "md" | "lg" };
export type InputProps = Omit<ComponentPropsWithRef<"input">, "size"> & FieldProps;
export type TextareaProps = ComponentPropsWithRef<"textarea"> & FieldProps;
const CONTROL = "v2-control w-full min-w-0 rounded-lg border bg-[var(--v2-panel-2)] px-2 py-1 text-v2-base text-[var(--v2-text)] placeholder:text-[var(--v2-muted)]";
function Field({ id, label, description, error, optional, required, children }: FieldProps & { id: string; required?: boolean; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1">
    <label htmlFor={id} className="text-v2-base text-[var(--v2-text)]">{label}{required ? " (required)" : optional ? " (optional)" : ""}</label>
    {description && <div id={`${id}-description`} className="text-v2-body text-[var(--v2-muted)]">{description}</div>}
    {children}
    {error && <div id={`${id}-error`} className="text-v2-base text-[var(--v2-bad)]">{error}</div>}
  </div>;
}
function describedBy(id: string, description: ReactNode, error: string | null | undefined, existing?: string) {
  return [existing, description ? `${id}-description` : undefined, error ? `${id}-error` : undefined].filter(Boolean).join(" ") || undefined;
}
export function Input({ label, description, error, optional, size = "md", id: supplied, className = "", ...props }: InputProps) {
  const generated = useId();
  const id = supplied ?? generated;
  return <Field {...{ id, label, description, error, optional }} required={props.required}>
    <input {...props} id={id} data-size={size} aria-invalid={error ? true : props["aria-invalid"]} aria-describedby={describedBy(id, description, error, props["aria-describedby"])}
      className={`${CONTROL} ${error ? "border-[var(--v2-bad)]" : "border-[var(--v2-control-edge)]"} ${className}`} />
  </Field>;
}
export function Textarea({ label, description, error, optional, size = "md", id: supplied, className = "", ...props }: TextareaProps) {
  const generated = useId();
  const id = supplied ?? generated;
  return <Field {...{ id, label, description, error, optional }} required={props.required}>
    <textarea {...props} id={id} data-size={size} aria-invalid={error ? true : props["aria-invalid"]} aria-describedby={describedBy(id, description, error, props["aria-describedby"])}
      className={`${CONTROL} ${error ? "border-[var(--v2-bad)]" : "border-[var(--v2-control-edge)]"} ${className}`} />
  </Field>;
}
