import { ComponentHandler } from './component.interface.js';

export class PromptInputHandler implements ComponentHandler {
  name = 'promptInput';
  selectors = [
    'rich-textarea .ql-editor',
    'rich-textarea [contenteditable="true"]',
    '[aria-label*="Prompt"]',
    'div[role="textbox"]',
    'rich-textarea > div > p',
    'textarea'
  ];

  queryDOM(root: Document | Element = document): Element | null {
    for (const selector of this.selectors) {
      const el = root.querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  async execute(args?: Record<string, unknown>): Promise<boolean> {
    const text = args?.text as string;
    if (!text) return false;

    const el = this.queryDOM();
    if (!el) return false;

    (el as HTMLElement).focus();
    // Never innerHTML: prompt text is attacker-influenced (tool input) and
    // must not be interpreted as markup. textContent + explicit <br> keeps
    // multiline prompts intact without an XSS sink.
    el.textContent = '';
    const lines = String(text).split('\n');
    lines.forEach((line, i) => {
      if (i > 0) el.appendChild(document.createElement('br'));
      el.appendChild(document.createTextNode(line));
    });
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

    return true;
  }
}
