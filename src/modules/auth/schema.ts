import { z } from 'zod';
import { CITY_SLUGS } from '../../lib/cities.js';
import { trimmed } from '../../lib/validate.js';

export const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address'));
export const password = z.string().min(8, 'Use at least 8 characters').max(200);

export const signInBody = z.object({ email, password: z.string().min(1) });

export const signUpBody = z.object({
  full_name: trimmed(120, 2),
  email,
  phone: trimmed(24, 7),
  password,
  business_name: trimmed(120, 2),
  city: z.enum(CITY_SLUGS),
  referral_code: z.string().trim().toUpperCase().max(20).optional(),
});

export const forgotBody = z.object({ email });
export const resetBody = z.object({ token: z.string().min(20), password });
export const changePasswordBody = z.object({ current_password: z.string().min(1), password });
export const acceptInviteBody = z.object({
  token: z.string().min(20),
  full_name: trimmed(120, 2).optional(),
  password: password.optional(),
});
