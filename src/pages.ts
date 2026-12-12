const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const html = (value: string) => value.replace(/[&<>"']/g, char => entities[char]!);

export function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)} | SolidTime MCP</title><link rel="stylesheet" href="/style.css"></head>
<body><main><a class="brand" href="/">SolidTime MCP</a><h1>${html(title)}</h1>${content}</main></body></html>`;
}

export function tokenFields(instances: Map<string, string>, selected?: string): string {
  const options = Array.from(instances, ([origin, name]) =>
    `<option value="${html(origin)}"${origin === selected ? ' selected' : ''}>${html(name)} (${html(new URL(origin).host)})</option>`).join('');
  return `<label for="instance">SolidTime instance</label><select id="instance" name="instance" required>${options}</select>
<label for="token">Personal API token</label><input id="token" name="token" type="password" required maxlength="8192" autocomplete="off" spellcheck="false" autocapitalize="none">
<p class="hint">In SolidTime, open <strong>Profile Settings</strong> and choose <strong>Create API Token</strong>.</p>`;
}

export function accountDetails(name: string, email: string, origin: string) {
  return `<dl><dt>Account</dt><dd>${html(name)}</dd><dt>Email</dt><dd>${html(email)}</dd><dt>Instance</dt><dd>${html(new URL(origin).host)}</dd></dl>`;
}

export const styles = `
:root { color-scheme: light dark; font: 16px/1.55 system-ui, sans-serif; --bg: #f1f5f4; --surface: #fff; --text: #182b28; --muted: #45625d; --line: #a8bdb8; --button: #00624f; }
@media (prefers-color-scheme: dark) { :root { --bg: #0e1d1a; --surface: #172a25; --text: #ebf5f1; --muted: #bdd4ce; --line: #58766d; --button: #006b55; } }
* { box-sizing: border-box; } body { margin: 0; min-height: 100vh; padding: clamp(1rem, 8vw, 5rem) 1rem; background: var(--bg); color: var(--text); }
main { max-width: 34rem; margin: auto; padding: clamp(1.25rem, 5vw, 2.5rem); border: 1px solid var(--line); border-radius: 1.25rem; background: var(--surface); }
a { color: inherit; text-underline-offset: .2rem; } .brand { color: var(--muted); font-weight: 700; font-size: .9rem; text-decoration: none; }
h1 { margin: .55rem 0 1rem; font-size: clamp(1.75rem, 7vw, 2.5rem); line-height: 1.1; letter-spacing: -.04em; } p { margin: 0 0 1.2rem; }
label { display: block; margin: 1rem 0 .4rem; font-weight: 650; } input, select, button { font: inherit; } input:not([type=checkbox]), select { width: 100%; min-height: 2.8rem; padding: .5rem .75rem; border: 1px solid var(--line); border-radius: .55rem; color: var(--text); background: var(--surface); }
.hint { color: var(--muted); font-size: .91rem; margin-top: .4rem; } button { border: 0; border-radius: .55rem; background: var(--button); color: #fff; padding: .7rem 1rem; font-weight: 650; cursor: pointer; } .secondary { border: 1px solid var(--line); background: var(--surface); color: var(--text); }
.actions { display: flex; flex-wrap: wrap; gap: .65rem; margin-top: 1.25rem; } dl { border: 1px solid var(--line); border-radius: .65rem; padding: .8rem 1rem; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem .9rem; } dt { font-weight: 650; } dd { margin: 0; overflow-wrap: anywhere; }
:focus-visible { outline: 3px solid #3c9d8b; outline-offset: 3px; } [role=alert] { border-left: .25rem solid #c86e40; padding-left: .7rem; }
`;
