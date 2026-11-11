// Ember brand colors, matching the frontend theme
const BRAND = {
  bg: "#14100D",
  cardBg: "#1C1712",
  border: "#332920",
  text: "#F5ECE0",
  textMuted: "#DDCBB2",
  orange: "#FF7A29",
  orangeLight: "#FF9757",
  gold: "#F2C879",
};

// User-supplied text (names) must never be able to inject markup into an email.
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const first = (name) => esc(String(name || "").trim().split(" ")[0] || "there");

const wrapper = (content) => `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Emexstores</title>
  </head>
  <body style="margin:0; padding:0; background-color:${BRAND.bg}; font-family: 'Segoe UI', Helvetica, Arial, sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${BRAND.bg}; padding: 40px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 440px; background-color:${BRAND.cardBg}; border:1px solid ${BRAND.border}; border-radius: 16px; overflow: hidden;">

            <!-- Header / Logo -->
            <tr>
              <td align="center" style="padding: 32px 32px 16px 32px;">
                <div style="display:inline-flex; align-items:center; gap:8px;">
                  <span style="font-size: 26px;">🔥</span>
                  <span style="font-family: Georgia, 'Fraunces', serif; font-size: 24px; font-weight: 600; color:${BRAND.text}; letter-spacing: 0.5px;">Emexstores</span>
                </div>
              </td>
            </tr>

            <!-- Content -->
            <tr>
              <td style="padding: 8px 32px 32px 32px;">
                ${content}
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td style="padding: 20px 32px; border-top: 1px solid ${BRAND.border};">
                <p style="margin:0; font-size: 12px; color: ${BRAND.textMuted}77; text-align:center; line-height:1.6;">
                  You're receiving this email because an account was created with this address on Emexstores.<br />
                  If this wasn't you, you can safely ignore this email.
                </p>
              </td>
            </tr>

          </table>
          <p style="margin: 20px 0 0 0; font-size: 12px; color: ${BRAND.textMuted}55; text-align:center;">
            © ${new Date().getFullYear()} Emexstores. All rights reserved.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>
`;

const button = (url, label) => `
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin: 28px 0;">
    <tr>
      <td align="center" bgcolor="${BRAND.orange}" style="border-radius: 12px;">
        <a href="${url}" target="_blank"
          style="display:inline-block; padding: 14px 28px; font-size: 14px; font-weight: 600; color: #1C1712; text-decoration:none; border-radius: 12px; background: linear-gradient(135deg, ${BRAND.orangeLight}, ${BRAND.orange});">
          ${label}
        </a>
      </td>
    </tr>
  </table>
`;

const fallbackLink = (url) => `
  <p style="margin: 0 0 4px 0; font-size: 12px; color: ${BRAND.textMuted}99;">
    Or copy and paste this link into your browser:
  </p>
  <p style="margin:0; font-size: 12px; word-break: break-all;">
    <a href="${url}" style="color: ${BRAND.orangeLight}; text-decoration: underline;">${url}</a>
  </p>
`;

// --- Email templates ---

const verificationEmail = ({ name, verifyUrl }) =>
  wrapper(`
    <h1 style="margin:0 0 4px 0; font-family: Georgia, 'Fraunces', serif; font-size: 20px; color:${BRAND.text};">
      Welcome to Emexstores, ${first(name)} 👋
    </h1>
    <p style="margin: 12px 0 0 0; font-size: 14px; line-height: 1.6; color:${BRAND.textMuted};">
      You're one step away from ordering from your favourite spots. Please confirm this is your email address to activate your account.
    </p>

    ${button(verifyUrl, "Verify email address")}

    ${fallbackLink(verifyUrl)}

    <p style="margin: 24px 0 0 0; font-size: 12px; color:${BRAND.textMuted}88;">
      This link expires in 24 hours. If it expires, you can request a new one from the login page.
    </p>
  `);

// --- Vendor (business) onboarding verification email ---
const vendorVerificationEmail = ({ name, businessName, verifyUrl }) =>
  wrapper(`
    <h1 style="margin:0 0 4px 0; font-family: Georgia, 'Fraunces', serif; font-size: 20px; color:${BRAND.text};">
      Let's get ${esc(businessName)} listed 🏪
    </h1>
    <p style="margin: 12px 0 0 0; font-size: 14px; line-height: 1.6; color:${BRAND.textMuted};">
      Hi ${first(name)}, thanks for choosing Emexstores to grow your business. Verify your email
      to unlock your vendor dashboard, where you'll set up your menu, manage incoming orders, and
      track your earnings.
    </p>

    ${button(verifyUrl, "Verify email & access dashboard")}

    ${fallbackLink(verifyUrl)}

    <p style="margin: 24px 0 0 0; font-size: 12px; color:${BRAND.textMuted}88;">
      This link expires in 24 hours. Once verified, our team may reach out to help you finish
      setting up your storefront.
    </p>
  `);

// --- Rider onboarding verification email ---
const riderVerificationEmail = ({ name, verifyUrl }) =>
  wrapper(`
    <h1 style="margin:0 0 4px 0; font-family: Georgia, 'Fraunces', serif; font-size: 20px; color:${BRAND.text};">
      Ready to start earning, ${first(name)}? 🏍️
    </h1>
    <p style="margin: 12px 0 0 0; font-size: 14px; line-height: 1.6; color:${BRAND.textMuted};">
      You're almost set to start delivering with Emexstores. Verify your email to activate your rider
      account, go online, and start receiving delivery requests near you.
    </p>

    ${button(verifyUrl, "Verify email & go online")}

    ${fallbackLink(verifyUrl)}

    <p style="margin: 24px 0 0 0; font-size: 12px; color:${BRAND.textMuted}88;">
      This link expires in 24 hours. Set your own hours, pick your delivery zone, and get paid
      weekly straight to your bank account.
    </p>
  `);

// --- Password reset email ---
const passwordResetEmail = ({ name, resetUrl }) =>
  wrapper(`
    <h1 style="margin:0 0 4px 0; font-family: Georgia, 'Fraunces', serif; font-size: 20px; color:${BRAND.text};">
      Reset your password, ${first(name)}
    </h1>
    <p style="margin: 12px 0 0 0; font-size: 14px; line-height: 1.6; color:${BRAND.textMuted};">
      We got a request to reset the password on your Emexstores account. Tap the button below to choose a new one.
    </p>

    ${button(resetUrl, "Choose a new password")}

    ${fallbackLink(resetUrl)}

    <p style="margin: 24px 0 0 0; font-size: 12px; color:${BRAND.textMuted}88;">
      This link works once and expires in 1 hour. If you didn't ask for this, you can ignore this email — your password won't change.
    </p>
  `);

const passwordChangedEmail = ({ name }) =>
  wrapper(`
    <h1 style="margin:0 0 4px 0; font-family: Georgia, 'Fraunces', serif; font-size: 20px; color:${BRAND.text};">
      Your password was changed
    </h1>
    <p style="margin: 12px 0 0 0; font-size: 14px; line-height: 1.6; color:${BRAND.textMuted};">
      Hi ${first(name)}, this is a confirmation that the password on your Emexstores account was just changed.
      If this wasn't you, reset it again straight away and contact support.
    </p>
  `);

module.exports = {
  passwordResetEmail,
  passwordChangedEmail,
  verificationEmail,
  vendorVerificationEmail,
  riderVerificationEmail,
  BRAND,
};
