import { useState } from "react";
import type { InstallPatch, LocalInstall } from "phoebe-agent/contracts";
import { Button } from "~/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "~/components/ui/field";
import { Input } from "~/components/ui/input";

export function ProjectSettings({
  install,
  onUpdate,
  onPickLocation,
}: {
  install: LocalInstall;
  onUpdate: (patch: InstallPatch) => Promise<void>;
  onPickLocation: () => Promise<string | null>;
}) {
  const [draft, setDraft] = useState(install.label ?? "");
  const [saving, setSaving] = useState(false);
  const [trouble, setTrouble] = useState<string | null>(null);
  const folderName = folderNameOf(install);
  const changed = draft.trim() !== (install.label ?? "");

  const save = async (patch: InstallPatch): Promise<void> => {
    setSaving(true);
    setTrouble(null);
    try {
      await onUpdate(patch);
    } catch (error) {
      setTrouble(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="project-settings" aria-label="This project">
      <Field className="project-row">
        <div className="project-row-text">
          <FieldLabel>Display name</FieldLabel>
          <FieldDescription>
            What the rail calls it. Empty means the folder&apos;s own name,{" "}
            <span className="mono">{folderName}</span>.
          </FieldDescription>
        </div>
        <form
          className="project-row-control"
          onSubmit={(event) => {
            event.preventDefault();
            void save({ label: draft.trim() === "" ? null : draft.trim() });
          }}
        >
          <Input
            size="sm"
            value={draft}
            placeholder={folderName}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" variant="outline" size="sm" disabled={saving || !changed}>
            Save
          </Button>
        </form>
      </Field>
      <Field className="project-row">
        <div className="project-row-text">
          <FieldLabel>Location</FieldLabel>
          <FieldDescription>
            Points this entry at another folder. Nothing is moved on disk; the new folder is read as
            it stands, and the name above comes along.
          </FieldDescription>
        </div>
        <div className="project-row-control">
          <Input size="sm" className="mono" value={install.dir} readOnly title={install.dir} />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => {
              void onPickLocation()
                .then((picked) => {
                  if (picked !== null && picked !== install.dir) return save({ dir: picked });
                  return undefined;
                })
                .catch((error: unknown) => {
                  setTrouble(error instanceof Error ? error.message : String(error));
                });
            }}
          >
            Change…
          </Button>
        </div>
      </Field>
      {trouble === null ? null : (
        <p className="trouble" role="alert">
          {trouble}
        </p>
      )}
    </section>
  );
}

function folderNameOf(install: LocalInstall): string {
  if (install.wsl !== undefined) return install.wsl.dir.split("/").pop() || install.wsl.distro;
  const segments = install.dir.split(/[\\/]+/).filter((segment) => segment !== "");
  return segments[segments.length - 1] ?? install.dir;
}
