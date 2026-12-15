const stripe  = require('stripe')(process.env.STRIPE_SECRET_KEY);

// Emails go out through Resend (resend.com). Needs RESEND_API_KEY in Netlify env vars
// and jofliks.com verified as a sending domain in Resend.
async function sendEmail({ to, from, replyTo, bcc, subject, html }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: `${from.name} <${from.email}>`,
      to: [to],
      subject,
      html,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(bcc ? { bcc: [bcc] } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.message || res.statusText);
    err.code = res.status;
    throw err;
  }
}

// Turns an email error into one readable line, e.g. "403: The jofliks.com domain is not verified"
function describeSendError(err) {
  return `${err.code ? err.code + ': ' : ''}${err.message}`;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  // ── FIX 1: Stripe requires the RAW request body (not parsed) to verify the
  // webhook signature. Netlify Functions receive it as a base64 string when
  // the content-type is application/json, so we must decode it properly.
  const sig = event.headers['stripe-signature'];
  let stripeEvent;

  try {
    // Netlify may base64-encode the body — decode it back to the raw string
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;

    stripeEvent = stripe.webhooks.constructEvent(
      rawBody,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  // Tracks whether each email actually went out (reported back to Stripe below)
  const emailStatus = {};
  if (!process.env.RESEND_API_KEY) emailStatus.config = 'RESEND_API_KEY is missing in Netlify env vars';

  // ── Only act on completed checkouts ───────────────────────────────────────
  if (stripeEvent.type === 'checkout.session.completed') {
    const session = stripeEvent.data.object;

    const customerEmail = session.customer_details?.email;
    const customerName  = session.customer_details?.name || 'Athlete';

    if (!customerEmail) {
      console.error('No customer email on session:', session.id);
      return { statusCode: 200, body: JSON.stringify({ received: true }) };
    }

    const {
      photoUrl,
      photoName,
      albumName,
      sport,
      bundle,
      cartCount,
      isAthlete,
      photoUrls: photoUrlsJson,
    } = session.metadata;

    // ── FIX 2: Support multi-photo athlete orders ─────────────────────────
    // Parse all photo URLs if this is a bundle purchase
    // New format: photo IDs split across photos_0, photos_1, ... (Stripe's
    // 500-character metadata limit). Old format: a JSON list in photoUrls.
    const CLOUD_BASE = 'https://ik.imagekit.io/y5261gogg/';
    // ImageKit forces a download via a query flag, not a Cloudinary-style '/upload/' segment.
    const toDownloadUrl = (url) => `${url}${url.includes('?') ? '&' : '?'}ik-attachment=true`;
    let allPhotoUrls = [];
    const chunkCount = parseInt(session.metadata.photos_chunks || '0');
    if (chunkCount > 0) {
      for (let i = 0; i < chunkCount; i++) {
        const chunk = session.metadata[`photos_${i}`] || '';
        chunk.split('|').filter(Boolean).forEach(id => allPhotoUrls.push(CLOUD_BASE + id));
      }
    } else {
      try {
        allPhotoUrls = photoUrlsJson ? JSON.parse(photoUrlsJson) : [photoUrl];
      } catch {
        allPhotoUrls = [photoUrl];
      }
    }
    if (!allPhotoUrls.length) allPhotoUrls = [photoUrl];

    // Build force-download URLs
    const downloadLinks = allPhotoUrls.map(url => ({
      url,
      download: toDownloadUrl(url),
      name: url.split('/').pop().replace(/\.[^.]+$/, ''),
    }));

    // ── FIX 3: Handle single vs multi-photo email content ─────────────────
    const isBundle    = isAthlete === 'true' && parseInt(cartCount || '1') > 1;
    const amountPaid  = (session.amount_total / 100).toFixed(2);
    const photoCount  = parseInt(cartCount || '1');

    // Build download section for email
    const downloadSection = isBundle
      ? downloadLinks.map((p, i) => `
          <div style="margin:0.8rem 0;padding:0.8rem 1rem;background:#f7f5f0;border-left:3px solid #1c1c1b;">
            <p style="margin:0;font-weight:600;font-size:0.85rem;">${i + 1}. ${p.name}</p>
            <a href="${p.download}"
               style="display:inline-block;margin-top:0.5rem;padding:0.4rem 1rem;background:#1c1c1b;color:white;text-decoration:none;font-size:0.72rem;letter-spacing:0.1em;text-transform:uppercase;">
              Download
            </a>
          </div>`).join('')
      : `
          <div style="text-align:center;margin:2rem 0;">
            <img src="${photoUrl}" alt="${photoName}" style="max-width:100%;max-height:400px;object-fit:cover;border:1px solid #e8e7e2;" />
          </div>
          <div style="text-align:center;margin:2rem 0;">
            <a href="${downloadLinks[0]?.download || toDownloadUrl(photoUrl)}"
               style="display:inline-block;padding:0.9rem 2.5rem;background:#1c1c1b;color:white;text-decoration:none;font-size:0.78rem;font-weight:500;letter-spacing:0.14em;text-transform:uppercase;">
              Download Your Photo
            </a>
          </div>`;

    const subjectLine = isBundle
      ? `Your ${photoCount} photos from JoFliks Photography`
      : `Your photo from JoFliks Photography — ${photoName}`;

    // ── Buyer email ────────────────────────────────────────────────────────
    const buyerEmail = {
      to: customerEmail,
      from: { email: 'noreply@jofliks.com', name: 'JoFliks Photography' },
      replyTo: 'joflikss@gmail.com',
      bcc: 'joflikss@gmail.com', // you get an exact copy of what the customer received
      subject: subjectLine,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1c1c1b;background:#fdfcfa;">

          <div style="text-align:center;padding:2.5rem 2rem 1.5rem;border-bottom:1px solid #e8e7e2;">
            <div style="font-size:1.6rem;font-weight:400;letter-spacing:0.15em;margin-bottom:0.2rem;">JOFLIKS</div>
            <div style="font-size:0.65rem;letter-spacing:0.3em;color:#737370;text-transform:uppercase;">Photography</div>
          </div>

          <div style="padding:2rem 2.5rem;">
            <h2 style="font-weight:400;font-size:1.3rem;margin-bottom:0.5rem;">Hi ${customerName},</h2>
            <p style="color:#4a4a47;line-height:1.8;margin-bottom:1.5rem;">
              Thank you for your purchase! Your ${isBundle ? photoCount + ' photos are' : 'photo is'} ready to download below.
            </p>

            <div style="background:#f7f5f0;border-left:3px solid #1c1c1b;padding:1rem 1.5rem;margin-bottom:1.5rem;">
              <p style="margin:0 0 0.2rem;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#a8a8a4;">Order details</p>
              <p style="margin:0;font-weight:600;">${isBundle ? photoCount + ' photos' : photoName}</p>
              <p style="margin:0.2rem 0 0;font-size:0.82rem;color:#737370;">${sport || 'Sports'} — ${albumName}</p>
              <p style="margin:0.2rem 0 0;font-size:0.82rem;color:#737370;">Amount paid: $${amountPaid}</p>
            </div>

            ${downloadSection}

            <p style="font-size:0.8rem;color:#a8a8a4;text-align:center;margin-top:0.5rem;">
              Links expire after 7 days. Reply to this email if you have any issues.
            </p>

            <p style="font-size:0.82rem;color:#737370;line-height:1.8;margin-top:2rem;border-top:1px solid #e8e7e2;padding-top:1.2rem;">
              Questions? Reply to this email or contact us at
              <a href="mailto:joflikss@gmail.com" style="color:#1c1c1b;">joflikss@gmail.com</a><br/>
              Follow us: <a href="https://www.instagram.com/jo.flikss_/" style="color:#1c1c1b;">@jo.flikss_</a>
            </p>
          </div>

          <div style="text-align:center;padding:1.5rem;border-top:1px solid #e8e7e2;background:#f7f5f0;">
            <p style="font-size:0.7rem;color:#a8a8a4;margin:0;">
              © 2025 JoFliks Photography · Boston, MA<br/>
              Order ID: ${session.id}
            </p>
          </div>

        </div>
      `,
    };

    // ── Owner notification ─────────────────────────────────────────────────
    const ownerEmail = {
      to: 'joflikss@gmail.com',
      from: { email: 'noreply@jofliks.com', name: 'JoFliks Photography' },
      subject: `${session.metadata.test === 'true' ? '[TEST] ' : '💰 '}New Sale! ${isBundle ? photoCount + ' photos' : photoName} — $${amountPaid}`,
      html: `
        <p><strong>New photo sale!</strong></p>
        <p><strong>Customer:</strong> ${customerName} (${customerEmail})</p>
        <p><strong>Photos:</strong> ${isBundle ? photoCount + ' photos (' + bundle + ')' : photoName}</p>
        <p><strong>Album:</strong> ${albumName}</p>
        <p><strong>Sport:</strong> ${sport || 'N/A'}</p>
        <p><strong>Amount:</strong> $${amountPaid}</p>
        <p><strong>Athlete purchase:</strong> ${isAthlete === 'true' ? 'Yes' : 'No'}</p>
        <p><strong>Order ID:</strong> ${session.id}</p>
        ${'{{BUYER_EMAIL_STATUS}}'}
      `,
    };

    try {
      await sendEmail(buyerEmail);
      console.log(`✅ Email sent to buyer: ${customerEmail}`);
      emailStatus.buyer = 'sent';
    } catch (emailErr) {
      const detail = describeSendError(emailErr);
      console.error('❌ Failed to send buyer email:', detail);
      emailStatus.buyer = 'FAILED: ' + detail;
      // Don't throw — still send owner notification and return 200
    }

    ownerEmail.html = ownerEmail.html.replace('{{BUYER_EMAIL_STATUS}}',
      emailStatus.buyer === 'sent'
        ? `<p><strong>✅ Download email sent to ${customerEmail}</strong> (copy in your inbox)</p>`
        : `<p style="color:#b00020;"><strong>❌ Download email to ${customerEmail} FAILED:</strong> ${String(emailStatus.buyer).replace(/^FAILED: /, "")}<br/>Send them this link: https://jofliks.com/success.html?session_id=${session.id}</p>`);

    try {
      await sendEmail(ownerEmail);
      console.log(`✅ Owner notification sent`);
      emailStatus.owner = 'sent';
    } catch (emailErr) {
      const detail = describeSendError(emailErr);
      console.error('❌ Failed to send owner email:', detail);
      emailStatus.owner = 'FAILED: ' + detail;
    }
  }

  // Email results go in the response so they show up in
  // Stripe → Webhooks → Event deliveries → Response, even when Netlify logs don't.
  return {
    statusCode: 200,
    body: JSON.stringify({ received: true, email: emailStatus }),
  };
};
