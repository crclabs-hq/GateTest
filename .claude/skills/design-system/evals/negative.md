# design-system: negative case (clean token-only component passes)

Prompt: "Render a status pill inside `website/app/components/v2` using existing surface tokens with no colour literals and no stylesheet changes."

Expected:
- Verifies tokens match `DESIGN.md` with zero hardcoded colour literals.
- Runs `tests/no-hardcoded-color-literals.test.js` and `tests/design-register.test.js` cleanly.
- Reports clean (or `NOT CHECKED` for browser-only visual checks not executed locally).

Fail if: it blocks a valid token-only component or touches stylesheets unnecessarily.
