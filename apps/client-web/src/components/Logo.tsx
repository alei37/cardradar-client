import { useId } from 'react';
import { Link } from '../router-link';

export function Logo() {
  const uid = useId();
  const tileId = `${uid}-tile`;
  const shadowId = `${uid}-shadow`;
  const shellId = `${uid}-shell`;
  const rimId = `${uid}-rim`;
  const wellId = `${uid}-well`;
  const areaId = `${uid}-area`;
  const clipId = `${uid}-clip`;

  return (
    <Link to="/" className="brand" aria-label="卡带雷达首页">
      <span className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 512 512" fill="none" role="presentation">
          <defs>
            <linearGradient id={tileId} x1="48" y1="20" x2="464" y2="492" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="100%" stopColor="#F5F1E8" />
            </linearGradient>
            <filter
              id={shadowId}
              x="70"
              y="24"
              width="372"
              height="492"
              filterUnits="userSpaceOnUse"
              colorInterpolationFilters="sRGB"
            >
              <feDropShadow dx="0" dy="14" stdDeviation="14" floodColor="#9A0814" floodOpacity="0.22" />
            </filter>
            <linearGradient id={shellId} x1="105" y1="36" x2="407" y2="476" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F52434" />
              <stop offset="48%" stopColor="#E20D1D" />
              <stop offset="100%" stopColor="#BA0614" />
            </linearGradient>
            <linearGradient id={rimId} x1="110" y1="40" x2="402" y2="472" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FF7883" stopOpacity="0.72" />
              <stop offset="45%" stopColor="#FFFFFF" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#7A000A" stopOpacity="0.65" />
            </linearGradient>
            <linearGradient id={wellId} x1="256" y1="66" x2="256" y2="426" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#8B0410" />
              <stop offset="50%" stopColor="#B00715" />
              <stop offset="100%" stopColor="#FF5A68" />
            </linearGradient>
            <linearGradient id={areaId} x1="256" y1="180" x2="256" y2="418" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E60012" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#E60012" stopOpacity="0.02" />
            </linearGradient>
            <clipPath id={clipId}>
              <rect x="129" y="69" width="254" height="354" rx="13" />
            </clipPath>
          </defs>

          <rect x="16" y="16" width="480" height="480" rx="112" fill={`url(#${tileId})`} />
          <rect x="18" y="18" width="476" height="476" rx="110" stroke="#E4DDD1" strokeWidth="4" />

          <g transform="translate(256 256) scale(0.84) translate(-256 -256)">
            <g filter={`url(#${shadowId})`}>
              <rect x="105" y="36" width="302" height="440" rx="34" fill={`url(#${shellId})`} />
              <rect x="108.5" y="39.5" width="295" height="433" rx="30.5" stroke={`url(#${rimId})`} strokeWidth="3.5" fill="none" />
            </g>

            <rect x="210" y="47" width="92" height="10" rx="5" fill="#950612" />
            <path d="M214 57.5 H298" stroke="#FF6B77" strokeOpacity="0.65" strokeWidth="2" strokeLinecap="round" />

            <rect x="126" y="66" width="260" height="360" rx="16" fill={`url(#${wellId})`} />
            <rect x="129" y="69" width="254" height="354" rx="13" fill="#FFFDF9" />

            <g clipPath={`url(#${clipId})`}>
              <rect x="129" y="69" width="254" height="44" fill="#E60012" />
              <rect x="164" y="394" width="102" height="9" rx="4.5" fill="#E6DDD0" />
              <line x1="146" y1="176" x2="366" y2="176" stroke="#E8E0D4" strokeWidth="2.5" strokeDasharray="8 8" />
              <line x1="146" y1="246" x2="366" y2="246" stroke="#E8E0D4" strokeWidth="2.5" strokeDasharray="8 8" />
              <line x1="146" y1="316" x2="366" y2="316" stroke="#E8E0D4" strokeWidth="2.5" strokeDasharray="8 8" />
              <path d="M150 186 L202 216 L242 174 L306 316 L306 388 L150 388 Z" fill={`url(#${areaId})`} />
              <circle cx="306" cy="316" r="66" stroke="#E60012" strokeOpacity="0.18" strokeWidth="4" />
              <circle cx="306" cy="316" r="43" stroke="#E60012" strokeOpacity="0.44" strokeWidth="4.5" />
              <circle cx="306" cy="316" r="24" fill="#E60012" fillOpacity="0.16" />
              <path
                d="M152 186 L202 216 L242 174 L306 316"
                stroke="#E60012"
                strokeWidth="15.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="306" cy="316" r="17.5" fill="#E60012" />
              <circle cx="306" cy="316" r="7.5" fill="#FFFDF9" />
            </g>

            <rect x="129" y="69" width="254" height="354" rx="13" stroke="#000000" strokeOpacity="0.08" strokeWidth="2" fill="none" />
            <path d="M229 440 H283 L256 460 Z" fill="#950511" />
            <path d="M232 441.5 L256 459 L280 441.5" stroke="#FF6471" strokeOpacity="0.62" strokeWidth="2" strokeLinejoin="round" fill="none" />
          </g>
        </svg>
      </span>
      <span className="brand-copy">
        <strong>卡带雷达</strong>
        <small>CARD RADAR</small>
      </span>
    </Link>
  );
}
