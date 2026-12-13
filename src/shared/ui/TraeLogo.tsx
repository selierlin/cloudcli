type TraeLogoProps = {
  className?: string;
};

/**
 * Rendered by the shared LLMProviderLogo when the provider is TRAE CLI.
 *
 * Taken from TRAE's own artwork, not redrawn: the `icon-logo` SVG in the
 * trae.ai site bundle (`main.4f91e620c4.js`, `viewBox 0 0 48 35`, fill
 * #32F08C) composed on the official favicon's dark tile. The tile colour
 * (#0A0B0D) and the mark's placement (scale 2/3 at x 8, y 12.4) were fitted
 * pixel-by-pixel against trae.ai's favicon.png, so this matches the brand
 * asset at every size instead of the earlier hand-scaled approximation.
 */
const TraeLogo = ({ className = 'w-5 h-5' }: TraeLogoProps) => (
  <svg
    viewBox="0 0 48 48"
    role="img"
    aria-label="TRAE"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect width="48" height="48" fill="#0A0B0D" />
    <g transform="translate(8 12.4) scale(0.66667)">
      <path
        fill="#32F08C"
        d="M48 34.642H6.857v-6.854H0V.358h48zM6.857 27.788h34.286V7.215H6.857zm17.145-10.391-4.849 4.848-4.848-4.848 4.848-4.848zm13.713-.003-4.848 4.848-4.848-4.848 4.848-4.848z"
      />
    </g>
  </svg>
);

export default TraeLogo;
