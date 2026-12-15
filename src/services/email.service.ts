import { resend } from "../config/resend";
import { env } from "../config/env";

// Thrown when an email can't be sent. "permanent" means retrying won't help
// (a rejected address, a refused sender); everything else is worth retrying.
export class EmailSendError extends Error {
  statusCode: number | null;
  permanent: boolean;

  constructor(message: string, statusCode: number | null, permanent: boolean) {
    super(message);
    this.statusCode = statusCode;
    this.permanent = permanent;
  }
}

export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Only Google Maps links are made clickable. Clinic and doctor names are typed
// by other people, so a link they put in a name stays plain text.
const MAPS_LINK = /https:\/\/www\.google\.com\/maps\/[^\s<]+/g;

// Escapes first, so nothing a user typed can become markup, then turns our own
// Maps links into a link and line breaks into <br>.
const textToHtml = (text: string): string =>
  escapeHtml(text)
    .replace(MAPS_LINK, (url) => `<a href="${url}">Open in Google Maps</a>`)
    .replace(/\n/g, "<br>");

const renderHtml = (
  title: string,
  bodyHtml: string,
  footer: string,
): string => `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px;">
    <p style="margin:0 0 4px;font-size:12px;color:#6b7280;">${escapeHtml(env.PLATFORM_NAME)}</p>
    <h2 style="margin:0 0 16px;font-size:20px;color:#111827;">${escapeHtml(title)}</h2>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#111827;">${bodyHtml}</p>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;">
    <p style="margin:0;font-size:12px;color:#6b7280;">${escapeHtml(footer)}</p>
  </div>
</body>
</html>`;

const statusOf = (err: any): number | null => {
  const status =
    err?.statusCode ?? err?.status ?? err?.error?.statusCode ?? null;
  return typeof status === "number" ? status : null;
};

// A 4xx answer means the request itself is wrong, so sending it again won't
// help. 408 (timeout) and 429 (rate limited) are the exceptions. A missing
// status (a network error) and 5xx errors are treated as temporary.
const isPermanent = (status: number | null): boolean =>
  status !== null &&
  status >= 400 &&
  status < 500 &&
  status !== 408 &&
  status !== 429;

const sendMail = async (
  to: string,
  subject: string,
  text: string,
  html: string,
): Promise<void> => {
  try {
    const result: any = await resend.emails.send({
      from: env.EMAIL_FROM,
      to,
      subject,
      text,
      html,
    });
    // Some versions of the SDK return an error object instead of throwing.
    if (result && result.error) throw result.error;
  } catch (err: any) {
    const status = statusOf(err);
    const message = String(
      err?.message ?? err?.error?.message ?? "Unknown email error",
    );
    throw new EmailSendError(message, status, isPermanent(status));
  }
};

// Verification and reset codes. These go straight out and are never written to
// the database in readable form. A failure is logged, not thrown: the account
// already exists, and resend-otp / forgot-password give the user a retry.
export const sendOtpEmail = async (
  to: string,
  otp: string,
  subject: string,
): Promise<void> => {

  // TEMPORARY: print the code in the terminal while Resend only delivers to your own address.
  // Remove this block once a sending domain is verified in Resend.
  if (env.NODE_ENV !== "production") {
    console.log(`[DEV OTP] ${subject} | ${to} | ${otp}`);
  }
  
  const minutes = env.OTP_EXPIRY_MINUTES;
  const text = `Your verification code is: ${otp}\n\nThis code expires in ${minutes} minutes. If you did not request it, you can ignore this email.`;
  const bodyHtml =
    `Your verification code is:<br>` +
    `<strong style="font-size:28px;letter-spacing:4px;">${otp}</strong><br><br>` +
    `This code expires in ${minutes} minutes. If you did not request it, you can ignore this email.`;

  try {
    await sendMail(
      to,
      subject,
      text,
      renderHtml(
        subject,
        bodyHtml,
        `This is a security email from ${env.PLATFORM_NAME}.`,
      ),
    );
  } catch (err) {
    console.error(
      "Failed to send OTP email:",
      err instanceof Error ? err.message : err,
    );
  }
};

// A copy of an inbox notification. Throws EmailSendError on failure, so the
// outbox can decide whether to retry.
export const sendNotificationEmail = async (
  to: string,
  title: string,
  body: string,
): Promise<void> => {
  const footer = `You are receiving this because you have an account with ${env.PLATFORM_NAME}. To stop these emails, turn off email notifications in your account settings.`;
  const text = `${title}\n\n${body}\n\n--\n${footer}`;

  await sendMail(to, title, text, renderHtml(title, textToHtml(body), footer));
};
