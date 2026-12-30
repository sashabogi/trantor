/** The room's glass ball as a sign, still. Its edge lies on whole points, so it is clear at 1 pixel per point too. */
export const GlassBall = () => <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden>
  <circle cx={8} cy={8} r={6.5} fill="currentColor" fillOpacity={.14} />
  <path d="M4.5 7.5a3.5 3.5 0 0 1 3-3" />
  <path d="M9 12a4 4 0 0 0 3-3" strokeOpacity={.5} />
</svg>;
