import type { Currency } from './money.js';

export type CitySlug = 'lagos' | 'accra' | 'nairobi';

export interface City {
  slug: CitySlug;
  name: string;
  country: 'NG' | 'GH' | 'KE';
  currency: Currency;
  timezone: string;
  dialCode: string;
  centre: { lat: number; lng: number };
}

export const CITIES: Record<CitySlug, City> = {
  lagos: {
    slug: 'lagos',
    name: 'Lagos',
    country: 'NG',
    currency: 'NGN',
    timezone: 'Africa/Lagos',
    dialCode: '234',
    centre: { lat: 6.5095, lng: 3.3711 },
  },
  accra: {
    slug: 'accra',
    name: 'Accra',
    country: 'GH',
    currency: 'GHS',
    timezone: 'Africa/Accra',
    dialCode: '233',
    centre: { lat: 5.6037, lng: -0.187 },
  },
  nairobi: {
    slug: 'nairobi',
    name: 'Nairobi',
    country: 'KE',
    currency: 'KES',
    timezone: 'Africa/Nairobi',
    dialCode: '254',
    centre: { lat: -1.2864, lng: 36.8172 },
  },
};

export const CITY_SLUGS = Object.keys(CITIES) as [CitySlug, ...CitySlug[]];

export function cityOf(slug: string): City {
  const city = CITIES[slug as CitySlug];
  if (!city) throw new Error(`Unknown city: ${slug}`);
  return city;
}
