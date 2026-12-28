import type { AnchorHTMLAttributes, ReactNode } from 'react';

const MAIN_SITE = 'https://cardradar.cc';
/** 这些路径属于线上主站，客户端不实现对应页面，点开就直接去线上看。 */
const MAIN_SITE_PREFIXES = [
  '/catalog',
  '/hardware',
  '/accessories',
  '/coupon-guide',
  '/games/',
  '/tips',
  '/about',
];

export function resolveHref(to: string): string {
  if (/^https?:\/\//i.test(to) || to.startsWith('#')) return to;
  if (MAIN_SITE_PREFIXES.some((prefix) => to === prefix || to.startsWith(prefix))) return MAIN_SITE + to;
  return to;
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  children?: ReactNode;
}

/** 极简路由替身：站内留在本地，主站页面跳到线上查价站。 */
export function Link({ to, children, ...rest }: LinkProps) {
  const href = resolveHref(to);
  const external = href.startsWith('http');
  return (
    <a href={href} {...rest} target={external ? '_blank' : rest.target} rel={external ? 'noreferrer noopener' : rest.rel}>
      {children}
    </a>
  );
}
