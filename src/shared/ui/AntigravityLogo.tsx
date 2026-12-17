type AntigravityLogoProps = {
  className?: string;
};

/**
 * Rendered by the shared LLMProviderLogo when the provider is the Antigravity
 * CLI.
 *
 * The CLI ships no mark of its own (no artwork in `~/.gemini`, no favicon in
 * the binary), so this is a drawn placeholder rather than a copied brand asset:
 * an orbit ring with a lifted body inside, in the teal the settings panel uses
 * for this provider. Inline SVG, so it survives an exported transcript the same
 * way every other provider's logo does.
 */
const AntigravityLogo = ({ className = 'w-5 h-5' }: AntigravityLogoProps) => (
  <svg
    viewBox="0 0 48 48"
    role="img"
    aria-label="Antigravity"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect width="48" height="48" rx="10" fill="#0F172A" />
    <ellipse
      cx="24"
      cy="24"
      rx="15"
      ry="6.5"
      stroke="#2DD4BF"
      strokeWidth="2.5"
      transform="rotate(-28 24 24)"
    />
    <circle cx="24" cy="24" r="5.5" fill="#2DD4BF" />
  </svg>
);

export default AntigravityLogo;
