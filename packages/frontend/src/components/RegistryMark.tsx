import logoBlack from '@/assets/brand/calimero-logo-black.svg';
import logoWhite from '@/assets/brand/calimero-logo-white.svg';

/**
 * The Calimero logo, in the colour for the current theme.
 *
 * The brand book ships the logo twice, black for paper and white for
 * graphite; both are rendered and CSS shows the one that matches
 * `data-theme` (`.logo-on-light` / `.logo-on-dark` in index.css), so a theme
 * switch never waits on an image request.
 */
export function CalimeroLogo({ className }: { className?: string }) {
  return (
    <>
      <img
        src={logoBlack}
        alt='Calimero'
        width={1270}
        height={395}
        className={`logo-on-light w-auto ${className ?? ''}`}
      />
      <img
        src={logoWhite}
        alt='Calimero'
        width={1270}
        height={395}
        className={`logo-on-dark w-auto ${className ?? ''}`}
      />
    </>
  );
}

/**
 * The Calimero logo with the product named beside it, behind a hairline: the
 * lockup the Calimero family uses for its products. The label is text in
 * sentence case, the brand book's Inter Tight.
 */
export function RegistryMark({
  variant = 'full',
  className,
}: {
  variant?: 'full' | 'compact';
  className?: string;
}) {
  const compact = variant === 'compact';

  return (
    <span
      className={`inline-flex items-center gap-3 ${className ?? ''}`}
      data-testid='registry-mark'
    >
      <CalimeroLogo
        className={compact ? 'h-[26px]' : 'h-[26px] min-[1100px]:h-[30px]'}
      />
      <span
        className={`border-l border-line-strong pl-3 font-medium leading-none whitespace-nowrap text-neutral-100 ${
          compact ? 'py-1 text-[15px]' : 'py-1 text-[15px] lg:text-[16px]'
        }`}
      >
        App Registry
      </span>
    </span>
  );
}
