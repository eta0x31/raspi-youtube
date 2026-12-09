// Sets the YouTube/Google GDPR consent cookie (SOCS=CAI) so the YouTube embed
// player can initialise without showing a kiosk-blocking "Before you continue"
// overlay. Without this cookie the embed never fires onReady and all casts hang
// on "Loading Video" forever.
//
// SOCS=CAI is the minimal valid proto-binary value meaning "consent given".
// It is set for both youtube.com and google.com so the IFrame API calls succeed.

function setConsentCookies() {
  const expires = (Date.now() / 1000) + 2 * 365 * 24 * 3600; // 2 years
  const domains = [
    { url: 'https://www.youtube.com', domain: '.youtube.com' },
    { url: 'https://www.google.com',  domain: '.google.com'  },
  ];
  for (const { url, domain } of domains) {
    chrome.cookies.set({
      url,
      name: 'SOCS',
      value: 'CAI',
      domain,
      path: '/',
      secure: true,
      sameSite: 'no_restriction',
      expirationDate: expires,
    });
  }
}

chrome.runtime.onInstalled.addListener(setConsentCookies);
chrome.runtime.onStartup.addListener(setConsentCookies);
