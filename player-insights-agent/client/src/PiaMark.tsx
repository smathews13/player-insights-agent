import { useState, type CSSProperties } from 'react';
import { brandShortName } from '../../shared/branding';
import { useBranding } from './branding';

import {
  PIA_LOCKUP_SEATS,
  PIA_MARK_VIEWBOX,
  PIA_NAME,
  PIA_DPAD_ENGRAVED,
  piaDpadCut,
  piaMarkElements,
  type PiaLockupName,
  type PiaLockupSeat,
  type PiaMarkElement,
  type PiaMarkPaint,
  type PiaMarkTone,
} from './pia-mark';

function paint(value: PiaMarkPaint | undefined): string | undefined {
  if (!value) return undefined;
  // Only light-surface tones set an outline; everywhere else it is not drawn.
  if (value === 'outline') return 'var(--pia-mark-outline, transparent)';
  return `var(--pia-mark-${value})`;
}

export function PiaShape({
  element,
  className,
  paintOverride,
  style,
  vectorEffect,
}: {
  element: PiaMarkElement;
  className?: string;
  paintOverride?: PiaMarkPaint;
  style?: CSSProperties;
  vectorEffect?: 'non-scaling-stroke';
}) {
  const fill = paint(element.fill ? (paintOverride ?? element.fill) : undefined) ?? 'none';
  const stroke = paint(element.stroke ? (paintOverride ?? element.stroke) : undefined);
  const common = {
    className,
    fill,
    stroke,
    strokeWidth: element.strokeWidth,
    opacity: element.opacity,
    vectorEffect,
    style,
    'data-pia-role': element.role,
  };

  if (element.kind === 'circle') {
    return <circle {...common} cx={element.cx} cy={element.cy} r={element.r} />;
  }
  if (element.kind === 'rect') {
    return (
      <rect {...common} x={element.x} y={element.y} width={element.width} height={element.height} rx={element.rx} />
    );
  }
  return (
    <path
      {...common}
      d={element.d}
      strokeDasharray={element.dash}
      strokeLinecap={element.linecap}
      strokeLinejoin={element.linejoin}
    />
  );
}

export function PiaDrawing({
  elements,
  shapeClassName,
}: {
  elements: readonly PiaMarkElement[];
  shapeClassName?: (element: PiaMarkElement, index: number) => string | undefined;
}) {
  // The arms' outline is drawn as a pass of its own, under the arms: each arm
  // stroked, then every arm filled over it, so only the outside edge of the cross
  // shows and the two arms do not draw a seam across each other at the centre.
  const outline = elements
    .filter((element) => element.role === 'arm')
    .map((element) => (
      <PiaShape
        // A screen width rather than a grid one, so a 16px mark and the loading
        // screen's both get a visible edge; half of it shows outside the cross.
        element={{ ...element, fill: 'ink', stroke: 'outline', strokeWidth: 2.5, role: 'outline' }}
        vectorEffect="non-scaling-stroke"
        className="pia-mark__outline"
        key={`outline-${JSON.stringify(element)}`}
      />
    ));
  return [
    ...outline,
    ...elements.map((element, index) => (
      <PiaShape element={element} className={shapeClassName?.(element, index)} key={JSON.stringify(element)} />
    )),
  ];
}

export function PiaMark({
  size,
  kind = 'dpad',
  tone = 'light',
  className,
  label,
  style,
}: {
  size: number;
  kind?: 'dpad' | 'cluster';
  tone?: PiaMarkTone;
  className?: string;
  label?: string;
  style?: CSSProperties;
}) {
  const cut = kind === 'dpad' ? piaDpadCut(size) : undefined;
  return (
    <svg
      className={`pia-mark pia-mark--${tone} pia-mark--${kind} ${className ?? ''}`.trim()}
      width={size}
      height={size}
      viewBox={`0 0 ${PIA_MARK_VIEWBOX} ${PIA_MARK_VIEWBOX}`}
      fill="none"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      style={style}
      data-pia-cut={cut}
    >
      <PiaDrawing elements={piaMarkElements(size, kind)} />
    </svg>
  );
}

/**
 * The canonical static Player Insights Agent identity.
 *
 * Unlike the responsive brand mark, an avatar always keeps all four engraved
 * controller glyphs and the ice center, even in compact identity seats. Loading
 * remains the separate animated PiaLoader primitive.
 */
export function PiaAvatar({
  size,
  width = size,
  height = size,
  tone = 'light',
  className,
  label,
  style,
}: {
  size: number;
  width?: number;
  height?: number;
  tone?: PiaMarkTone;
  className?: string;
  label?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      className={`pia-mark pia-avatar pia-mark--${tone} pia-mark--dpad ${className ?? ''}`.trim()}
      width={width}
      height={height}
      viewBox={`0 0 ${PIA_MARK_VIEWBOX} ${PIA_MARK_VIEWBOX}`}
      fill="none"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      style={style}
      data-pia-cut="engraved"
      data-pia-static="true"
    >
      <PiaDrawing elements={PIA_DPAD_ENGRAVED} />
    </svg>
  );
}

function LockupMark({
  measurements,
  tone,
}: {
  measurements: (typeof PIA_LOCKUP_SEATS)[PiaLockupSeat];
  tone: PiaMarkTone;
}) {
  const { logoUrl } = useBranding();
  const [failed, setFailed] = useState('');
  if (logoUrl && logoUrl !== failed) {
    return (
      <img
        className="pia-lockup__logo"
        src={logoUrl}
        alt=""
        aria-hidden="true"
        style={{ height: measurements.markHeight, maxWidth: measurements.mark * 4 }}
        onError={() => setFailed(logoUrl)}
      />
    );
  }
  return (
    <PiaAvatar size={measurements.mark} width={measurements.markWidth} height={measurements.markHeight} tone={tone} />
  );
}

function wordmarkTone(tone: PiaMarkTone): string {
  return `pia-type--${tone}`;
}

export function PiaWordmark({ tone = 'light', className }: { tone?: PiaMarkTone; className?: string }) {
  return (
    <span className={`pia-wordmark ${wordmarkTone(tone)} ${className ?? ''}`.trim()}>
      Player Insights <span className="pia-accent">Agent</span>
    </span>
  );
}

export function PiaAcronym({ tone = 'light', className }: { tone?: PiaMarkTone; className?: string }) {
  return (
    <span className={`pia-acronym ${wordmarkTone(tone)} ${className ?? ''}`.trim()} aria-label={PIA_NAME}>
      PI<span className="pia-accent">A</span>
    </span>
  );
}

export function PiaTrackedCaption({
  tone = 'light',
  children = PIA_NAME,
  className,
}: {
  tone?: PiaMarkTone;
  children?: string;
  className?: string;
}) {
  return <span className={`pia-caption ${wordmarkTone(tone)} ${className ?? ''}`.trim()}>{children}</span>;
}

function LockupName({ name, tone }: { name: PiaLockupName; tone: PiaMarkTone }) {
  const { settings } = useBranding();
  if (settings.appName) {
    // A deployment's own name is shown as typed, without the product's two-tone
    // treatment, and may shorten with an ellipsis where the product name may not.
    const fullClass = `pia-wordmark pia-wordmark--custom ${wordmarkTone(tone)}`;
    const shortClass = `pia-acronym pia-wordmark--custom ${wordmarkTone(tone)}`;
    const full = (
      <span className={fullClass} title={settings.appName}>
        {settings.appName}
      </span>
    );
    const short = (
      <span className={shortClass} aria-label={settings.appName} title={settings.appName}>
        {brandShortName(settings)}
      </span>
    );
    if (name === 'full') return full;
    if (name === 'acronym') return short;
    return (
      <>
        <span className={`${fullClass} pia-lockup__full`} title={settings.appName}>
          {settings.appName}
        </span>
        <span className={`${shortClass} pia-lockup__acronym`} aria-label={settings.appName} title={settings.appName}>
          {brandShortName(settings)}
        </span>
      </>
    );
  }
  if (name === 'full') return <PiaWordmark tone={tone} />;
  if (name === 'acronym') return <PiaAcronym tone={tone} />;
  return (
    <>
      <PiaWordmark tone={tone} className="pia-lockup__full" />
      <PiaAcronym tone={tone} className="pia-lockup__acronym" />
    </>
  );
}

export function PiaLockup({
  seat = 'header',
  name = seat === 'compact' ? 'acronym' : 'full',
  tone = 'light',
  className,
  id,
  as: Tag = 'span',
}: {
  seat?: PiaLockupSeat;
  name?: PiaLockupName;
  tone?: PiaMarkTone;
  className?: string;
  id?: string;
  as?: 'span' | 'div' | 'h1';
}) {
  const measurements = PIA_LOCKUP_SEATS[seat];
  const { settings } = useBranding();
  const style = {
    '--pia-lockup-gap': `${measurements.gap}px`,
    '--pia-lockup-type': `${measurements.type}px`,
  } as CSSProperties;

  return (
    <Tag
      id={id}
      className={`pia-lockup pia-lockup--${seat} pia-lockup--${name}${settings.appName ? ' pia-lockup--custom' : ''} ${
        className ?? ''
      }`.trim()}
      style={style}
    >
      <LockupMark measurements={measurements} tone={tone} />
      <LockupName name={name} tone={tone} />
    </Tag>
  );
}

export function PiaEmptyStateMark({
  size = 64,
  tone = 'light',
  className,
  label,
}: {
  size?: number;
  tone?: PiaMarkTone;
  className?: string;
  label?: string;
}) {
  return (
    <PiaMark
      size={size}
      kind="cluster"
      tone={tone}
      className={`pia-empty-mark ${className ?? ''}`.trim()}
      label={label}
    />
  );
}

export type { PiaLockupName, PiaLockupSeat, PiaMarkTone };
