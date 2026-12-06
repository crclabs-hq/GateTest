"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import PackPlate, { type ChooserPack } from "./PackPlate";

export type { ChooserPack, Specimen } from "./PackPlate";

/**
 * The reader's own sentences on the left; the selected audit answers on a glass
 * plate at the right, or inline under the sentence at 900px and below.
 */
export default function PackChooser({ packs, measuredAt, contactEmail }: {
  packs: ChooserPack[];
  measuredAt: string;
  contactEmail: string;
}) {
  const [selected, setSelected] = useState(packs[0]?.id ?? "");
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  if (packs.length === 0) {
    return (
      <div className="glass max-w-xl rounded-3xl p-7">
        <h2 className="mb-2 text-xl font-semibold text-[var(--ink)]">No audits are listed right now</h2>
        <p className="m-0 leading-relaxed text-[var(--ink-2)]">None of the packs in this build has a measured run yet, so none is shown. Contact us and we will tell you what is available.</p>
      </div>
    );
  }

  const onKey = (e: KeyboardEvent<HTMLUListElement>) => {
    const i = packs.findIndex((p) => p.id === selected);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % packs.length;
    else if (e.key === "ArrowUp") next = (i - 1 + packs.length) % packs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = packs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setSelected(packs[next].id);
    refs.current[packs[next].id]?.focus();
  };

  const current = packs.find((p) => p.id === selected) ?? packs[0];

  return (
    <div className="grid grid-cols-1 items-start gap-16 min-[901px]:grid-cols-[minmax(0,1fr)_540px]">
      <div className="min-w-0">
        <p className="mb-[18px] mt-0 text-[15px] text-[var(--ink-3)]">{packs.length} audits, each tried on public repositories</p>
        <ul aria-label="Your situation" className="m-0 list-none border-t border-[var(--rule)] p-0" onKeyDown={onKey}>
          {packs.map((p) => {
            const on = p.id === current.id;
            return (
              <li key={p.id} aria-current={on ? "true" : undefined} className={`border-b border-[var(--rule)] ${on ? "bg-[linear-gradient(90deg,color-mix(in_srgb,var(--blue-mark)_14%,transparent),transparent_70%)]" : ""}`}>
                <button
                  type="button"
                  ref={(el) => { refs.current[p.id] = el; }}
                  onClick={() => setSelected(p.id)}
                  className="group grid w-full cursor-pointer grid-cols-[18px_minmax(0,1fr)] items-baseline gap-3.5 border-0 bg-transparent px-0.5 py-[18px] text-left text-inherit focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--sky)] min-[901px]:grid-cols-[22px_minmax(0,1fr)_auto] min-[901px]:gap-[18px] min-[901px]:px-1 min-[901px]:py-[22px]"
                >
                  <span aria-hidden="true" className={`size-3 -translate-y-0.5 rounded-full ${on ? "bg-[var(--blue-mark)] shadow-[0_0_0_5px_color-mix(in_srgb,var(--blue-mark)_22%,transparent),0_0_18px_color-mix(in_srgb,var(--blue-mark)_90%,transparent)]" : "border-[1.5px] border-white/35"}`} />
                  <span className={`text-xl font-medium leading-tight tracking-tight transition-colors motion-reduce:transition-none min-[901px]:text-[clamp(21px,2vw,27px)] ${on ? "text-[var(--ink)]" : "text-[var(--ink-2)] group-hover:text-[var(--ink)]"}`}>{p.situation}</span>
                  <span className="hidden text-sm text-[var(--ink-3)] min-[901px]:inline">{p.category}</span>
                </button>
                {on ? (
                  <div className="pb-5 pt-1 min-[901px]:hidden">
                    <PackPlate pack={p} idPrefix="pk-inline" measuredAt={measuredAt} contactEmail={contactEmail} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="hidden min-w-0 min-[901px]:block">
        <PackPlate pack={current} idPrefix="pk-side" measuredAt={measuredAt} contactEmail={contactEmail} />
      </div>
    </div>
  );
}
