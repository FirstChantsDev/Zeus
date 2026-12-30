/** Which calls Clarus's browser can join, and what their links look like. */
export type LinkKind = 'teams' | 'meet';
const TEAMS_HOSTS = ['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft'];

/** The kind of call a link opens, or null when it is not one Clarus joins. */
export const linkKind = (link: string): LinkKind | null => {
    try {
        const u = new URL(link.trim());
        if (u.protocol !== 'https:' || u.username || u.port) return null;
        if (TEAMS_HOSTS.includes(u.hostname)) return 'teams';
        if (u.hostname === 'meet.google.com' && /^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)\/?$/i.test(u.pathname)) return 'meet';
    } catch { /* not a link */ }
    return null;
};
const IN_TEXT: Record<LinkKind, RegExp> = {
    teams: /https:\/\/teams\.(?:microsoft\.com|live\.com)\/(?:l\/meetup-join|meet)\/[^\s<>"\\]+/i,
    meet: /https:\/\/meet\.google\.com\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)/i,
};
export const findLink = (text: string, kind: LinkKind): string | null => (text.match(IN_TEXT[kind]) ?? [null])[0];
/** The kind this Clarus is set up for. */
export const linkKindHere = (): LinkKind => ((process.env.CLARUS_PLATFORM ?? '').toLowerCase() === 'meet' ? 'meet' : 'teams');
export const callName = (): string => (linkKindHere() === 'meet' ? 'Google Meet' : 'Teams');
