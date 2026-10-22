// Ember brand colors, matching the frontend theme
const BRAND = {
  bg: '#14100D',
  cardBg: '#1C1712',
  border: '#332920',
  text: '#F5ECE0',
  textMuted: '#DDCBB2',
  orange: '#FF7A29',
  orangeLight: '#FF9757',
};

const CLIENT_URL = (process.env.CLIENT_URL || "https://ember-client-khew.vercel.app").replace(/\/$/, "");

const button = (url, label) => `
  <a href="${url}"
    style="display:inline-block; margin-top: 24px; padding: 14px 28px; font-size: 14px; font-weight: 600; color: #1C1712; text-decoration:none; border-radius: 12px; background: linear-gradient(135deg, ${BRAND.orangeLight}, ${BRAND.orange});">
    ${label}
  </a>
`;

/**
 * Renders a branded full-page HTML response (success or error) for
 * browser-facing routes like email verification links.
 */
const renderStatusPage = ({ success, title, message, ctaUrl, ctaLabel }) => `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title} · Emexstores</title>
  </head>
  <body style="margin:0; padding:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background-color:${BRAND.bg}; background-image: radial-gradient(circle at 30% 20%, rgba(255,122,41,0.25), transparent 60%); font-family: 'Segoe UI', Helvetica, Arial, sans-serif;">
    <div style="width:100%; max-width:400px; margin:24px; padding:32px; background-color:${BRAND.cardBg}; border:1px solid ${BRAND.border}; border-radius:16px; text-align:center; box-shadow: 0 20px 60px rgba(0,0,0,0.35);">

      <div style="display:inline-flex; align-items:center; gap:8px; margin-bottom:24px;">
        <span style="font-size:24px;">🔥</span>
        <span style="font-family: Georgia, 'Fraunces', serif; font-size:22px; font-weight:600; color:${BRAND.text};">Ember</span>
      </div>

      <div style="width:56px; height:56px; margin:0 auto 16px auto; border-radius:50%; display:flex; align-items:center; justify-content:center; background-color:${success ? 'rgba(255,122,41,0.15)' : 'rgba(220,60,50,0.15)'};">
        <span style="font-size:26px;">${success ? '✅' : '⚠️'}</span>
      </div>

      <h1 style="margin:0 0 8px 0; font-family: Georgia, 'Fraunces', serif; font-size:20px; color:${BRAND.text};">
        ${title}
      </h1>
      <p style="margin:0; font-size:14px; line-height:1.6; color:${BRAND.textMuted};">
        ${message}
      </p>

      ${ctaUrl ? button(ctaUrl, ctaLabel) : ''}

    </div>
  </body>
</html>
`;

module.exports = { renderStatusPage, CLIENT_URL };