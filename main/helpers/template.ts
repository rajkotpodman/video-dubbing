export type TemplateData = Record<string, unknown>;

/**
 * Render simple template variables in `${name}` form.
 *
 * Uses a callback replacement so user text containing `$&`, `$1`, etc. is written
 * literally rather than interpreted as String.replace replacement patterns.
 * Glossary terms and subtitle text can legitimately contain these characters.
 */
export function renderTemplate(template: string, data: TemplateData): string {
  return template.replace(/\$\{([^{}]+)\}/g, (token, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(data, key)) return token;
    return data[key]?.toString() || '';
  });
}
