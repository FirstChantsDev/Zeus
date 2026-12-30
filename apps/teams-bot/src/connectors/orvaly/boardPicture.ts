/**
 * The decision board as a picture, for Orvaly's show_on_canvas (21 Dec).
 * suggest_canvas_change only works for the host's own team; in another
 * company's call an agent puts a PICTURE forward, and both sides approve it.
 * Plain SVG shapes and text only: Orvaly leaves out scripts, links and styles.
 */
type Item = { label: string, status: string, note?: string | null, heldOn?: string | null };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
/** Whole words onto lines of about `max` characters; never cut mid-word. */
const wrap = (text: string, max: number, lines: number): string[] => {
    const out: string[] = [''];
    for (const word of text.trim().split(/\s+/)) {
        const last = out[out.length - 1];
        if (last && (last + ' ' + word).length > max) out.push(word); else out[out.length - 1] = last ? `${last} ${word}` : word;
    }
    return out.length <= lines ? out : [...out.slice(0, lines - 1), `${out[lines - 1]}…`];
};

const LOOK = { bg: '#F9F7F2', card: '#FFFFFF', line: '#D6CDBA', ink: '#1A1612', muted: '#524943', brand: '#8A6230' };

export const boardPicture = (items: Item[], title = 'Decisions in this call'): string => {
    const W = 1200, X = 60, F = `font-family="'DM Sans', Helvetica, Arial, sans-serif"`;
    let y = 150;
    const rows = items.map((c, i) => {
        const closed = c.status === 'closed', held = c.status === 'held';
        const label = wrap(c.label, 58, 2);
        const note = wrap(closed ? (c.note || 'Agreed in the call') : held ? `Depends on: ${c.heldOn || 'a condition'}` : 'Not decided yet', 84, 3);
        const h = 44 + label.length * 34 + note.length * 28;
        const [word, fill, ink] = closed ? ['Closed', '#DDEFE6', '#1F6B50'] : held ? ['Held', '#F7E9CC', '#7A5A12'] : ['Open', LOOK.bg, LOOK.brand];
        const row = `<rect x="${X}" y="${y}" width="${W - 2 * X}" height="${h}" rx="14" fill="${LOOK.card}" stroke="${LOOK.line}" stroke-width="2"/>`
            + `<text x="${X + 30}" y="${y + 48}" ${F} font-size="27" font-weight="700" fill="${LOOK.brand}">${i + 1}</text>`
            + label.map((t, n) => `<text x="${X + 70}" y="${y + 48 + n * 34}" ${F} font-size="27" font-weight="700" fill="${LOOK.ink}">${esc(t)}</text>`).join('')
            + note.map((t, n) => `<text x="${X + 70}" y="${y + 48 + label.length * 34 + n * 28}" ${F} font-size="21" fill="${LOOK.muted}">${esc(t)}</text>`).join('')
            + `<rect x="${W - X - 142}" y="${y + 22}" width="112" height="40" rx="20" fill="${fill}" stroke="${ink}" stroke-width="1.5"/>`
            + `<text x="${W - X - 86}" y="${y + 49}" ${F} font-size="20" font-weight="700" text-anchor="middle" fill="${ink}">${word}</text>`;
        y += h + 18;
        return row;
    });
    const done = items.filter((c) => c.status === 'closed').length;
    const H = y + 30;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`
        + `<rect width="${W}" height="${H}" fill="${LOOK.bg}"/>`
        + `<text x="${X}" y="80" font-family="Newsreader, Georgia, serif" font-size="46" font-weight="600" fill="${LOOK.ink}">${esc(title)}</text>`
        + `<text x="${X}" y="118" ${F} font-size="22" fill="${LOOK.muted}">${done} of ${items.length} closed. Tracked live by Clarus.</text>`
        + rows.join('') + '</svg>';
};
