import type { CSSProperties } from "react";
import { cn } from "../lib/cn.js";
import { projectHue, projectMonogram } from "../lib/project-mark.js";

export interface ProjectChipProps {
  /** Project folder name (`AgentView.project`); null or empty renders nothing. */
  project: string | null | undefined;
  className?: string;
}

/**
 * Two-letter project marker (`[CA] Mikey`), T3 Code's monogram and hue so the
 * same project reads the same in both apps. Deterministic from the name, so
 * it is stable across reloads with no storage. Fixed width keeps CA and WW
 * aligned; it never shrinks next to a truncating name.
 */
export function ProjectChip({ project, className }: ProjectChipProps) {
  const name = project?.trim();
  if (!name) return null;
  const hue = `var(--project-${projectHue(name)})`;
  const style: CSSProperties = {
    // Text mixed toward --room-text so every hue clears 4.5:1 at this size
    // (tokens.css, audit U-8); the wash keeps the pure T3 hue.
    color: `color-mix(in oklab, ${hue} 60%, var(--room-text))`,
    backgroundColor: `color-mix(in oklab, ${hue} 15%, transparent)`,
  };
  return (
    <span
      className={cn(
        "inline-flex w-[24px] shrink-0 items-center justify-center rounded-[3px] py-[3px] font-[family-name:var(--rig-mono)] text-[11px] font-semibold leading-none tracking-normal",
        className,
      )}
      style={style}
      role="img"
      title={name}
      aria-label={`Project ${name}`}
    >
      {projectMonogram(name)}
    </span>
  );
}
