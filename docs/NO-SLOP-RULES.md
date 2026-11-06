> Craig 2026-11-04, mandatory for every platform that runs CI. Enforced by module `noSlop` (docs/MODULES.md) and the `no-slop` suite; the banned-pattern CI step is `noSlop:banned-line`. This file lists the banned tokens as text; `.md` is outside the rule's scope, so it does not fire on itself.

# No-Slop Rules

Owner mandate (Craig, 2026-11-04): "all platforms that run CI should have this. mandatory."
These rules apply to every task in this project. Breaking them counts as a failed task, even if the code "works."

## 1. Finish or flag — never fake

- Do not leave stubs, placeholders, `TODO`, `FIXME`, `// implement later`, `throw new Error("not implemented")`, or empty function bodies.
- Do not use mock data, hardcoded fake responses, or `setTimeout` fake loading in place of real logic unless I explicitly ask for a mock.
- Do not write code that pretends to succeed (returning `true`/`{ success: true }` without doing the work, or swallowing errors).
- If you cannot finish something (missing API key, unclear requirement, out of scope), STOP and tell me exactly what is missing. A clear "I couldn't do X because Y" is always better than a fake implementation.
- Do not say "done" until you have verified it (see section 4).

## 2. Code quality

- TypeScript strict mode. No `any`, no `@ts-ignore`, no `as unknown as` casts to silence errors. Fix the actual type.
- No empty `catch {}` blocks. Every error is handled, logged, or shown to the user with a useful message.
- No secrets, API keys, or URLs to production services hardcoded in source. Use environment variables and update `.env.example`.
- Do not invent APIs, packages, or function signatures. If unsure a library supports something, check the installed version's docs/types first.
- Do not add a dependency without telling me why, and prefer what's already in `package.json`.
- Do not delete or rewrite working code outside the scope of the task. Keep diffs focused.
- No duplicated logic. If you're copying a block a second time, extract it.
- Remove dead code, unused imports, and `console.log` debugging before finishing.

## 3. Design quality (no AI-slop look)

- Use the project's design tokens only: spacing scale, type scale, colours, radii. No arbitrary values like `mt-[13px]` or random hex codes.
- One primary accent colour. Neutrals do most of the work. No purple-to-blue gradients, glowing blobs, or glassmorphism unless the brand calls for it.
- No emojis as icons. Use the project's icon set consistently.
- Clear hierarchy: one H1 per page, and headings that actually differ in size and weight. Body text 16px minimum and comfortable line length (~60–75 characters).
- Real, specific copy. No "Lorem ipsum", "Unlock the power of…", "Revolutionize your workflow", or generic three-feature-card hero sections.
- Every data-driven component has all its states designed: loading, empty, error, and success. Plus disabled/hover/focus for interactive elements.
- Responsive by default: check mobile (375px), tablet, and desktop. Nothing overflows horizontally.
- Accessible: semantic HTML, labels on all inputs, visible focus states, colour contrast that passes WCAG AA, and keyboard-navigable.
- Consistent spacing and alignment. When in doubt, add more whitespace, not more elements.

## 4. Definition of done

Before saying a task is complete, run these and fix every failure:

1. `npm run typecheck` (or `tsc --noEmit`) — zero errors
2. `npm run lint` — zero errors, no new warnings
3. `npm run build` — succeeds
4. `npm test` — passes, and new logic has at least one test for the critical path
5. Search the diff for banned patterns (section 5) — zero hits

Then give me a short report:
- What you changed (files + one line each)
- What you verified and how
- Anything you couldn't finish, assumptions you made, or things I should check manually

## 5. Banned patterns (CI should fail on these)

```
TODO
FIXME
XXX
not implemented
implement later
placeholder
lorem ipsum
@ts-ignore
@ts-nocheck
: any
catch {}
catch (e) {}
console.log
```

Example CI step:

```bash
if git diff --cached -U0 | grep -nEi "TODO|FIXME|not implemented|implement later|placeholder|lorem ipsum|@ts-ignore|@ts-nocheck|console\.log"; then
  echo "Banned pattern found — finish the work or remove it."
  exit 1
fi
```

## 6. How to work

- For anything bigger than a small fix, outline the plan first (files to touch, approach), then build.
- Work in small, complete steps. Each step should leave the app building and working.
- If a requirement is ambiguous, ask one specific question rather than guessing.
- Match existing patterns in the codebase before introducing new ones.
