import { describe, expect, it } from 'vitest';
import { CANONICAL_ORIGIN, canonicalHandover } from './canonicalOrigin';

function at(href: string) {
  const { hostname, pathname, search, hash } = new URL(href);
  return { hostname, pathname, search, hash };
}

describe('canonicalHandover', () => {
  it('moves a visitor on the old hostname to the canonical origin, link and all', () => {
    expect(
      canonicalHandover({
        location: at('https://qravn.isainative.dev/?lang=nb#url=https%3A%2F%2Fevil.example%2F'),
        online: true,
        installed: false,
      }),
    ).toBe(`${CANONICAL_ORIGIN}/?lang=nb#url=https%3A%2F%2Fevil.example%2F`);
  });

  it('keeps the path, so a deep address survives the move', () => {
    expect(
      canonicalHandover({ location: at('https://qravn.isainative.dev/scan'), online: true, installed: false }),
    ).toBe(`${CANONICAL_ORIGIN}/scan`);
  });

  it('leaves every other host alone', () => {
    for (const href of [
      `${CANONICAL_ORIGIN}/#url=https%3A%2F%2Fevil.example`,
      'http://localhost:5173/',
      'https://gentle-mushroom-007600b03.7.azurestaticapps.net/',
    ]) {
      expect(canonicalHandover({ location: at(href), online: true, installed: false }), href).toBeNull();
    }
  });

  it('stays put offline, where the canonical origin has nothing cached', () => {
    expect(
      canonicalHandover({ location: at('https://qravn.isainative.dev/'), online: false, installed: false }),
    ).toBeNull();
  });

  it('stays put inside an installed app, which would otherwise fall out of its window', () => {
    expect(
      canonicalHandover({ location: at('https://qravn.isainative.dev/'), online: true, installed: true }),
    ).toBeNull();
  });
});
