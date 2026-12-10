import * as admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import { onCall, HttpsError, onRequest } from "firebase-functions/v2/https";
import { onDocumentUpdated, onDocumentCreated, onDocumentDeleted } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setGlobalOptions } from "firebase-functions/v2";
import { defineSecret } from "firebase-functions/params";
import * as nodemailer from "nodemailer";
import { connect, ImapSimple } from "imap-simple";
import { simpleParser } from "mailparser";
import express from "express";
import cors from "cors";
import * as crypto from "crypto";
// Initialize admin once
if (admin.apps.length === 0) {
  admin.initializeApp();
}

// Set global options
setGlobalOptions({ region: "us-central1", invoker: "public" });

// Database helper - Specify the named database if needed
const getDB = () => getFirestore();

const ALLOWED_ORIGINS = new Set([
  "https://localmile.plus",
  "https://localmile-plus.web.app",
]);
const DEFAULT_ORIGIN = "https://localmile.plus";

/**
 * Validates a client-supplied origin against the explicit allowlist.
 * Falls back to DEFAULT_ORIGIN when missing or not allowlisted.
 */
function resolveAllowedOrigin(origin: unknown): string {
  if (typeof origin === "string") {
    const normalized = origin.trim().replace(/\/$/, "");
    if (ALLOWED_ORIGINS.has(normalized)) {
      return normalized;
    }
  }
  return DEFAULT_ORIGIN;
}

const ACTIVATION_TOKEN_BYTES = 16; // 128-bit cryptographic token (32 hex chars)
const MAX_ACTIVATION_ATTEMPTS = 5;

function generateActivationToken(): string {
  return crypto.randomBytes(ACTIVATION_TOKEN_BYTES).toString("hex");
}

function safeTokenEquals(expected: unknown, actual: unknown): boolean {
  if (typeof expected !== "string" || typeof actual !== "string") {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

// Secrets
const gmailAppPassword = defineSecret("GMAIL_APP_PASSWORD");
const netsuiteApiKey = defineSecret("NETSUITE_API_KEY");
const prospectplusApiKey = defineSecret("PROSPECTPLUS_API_KEY");
const geminiApiKey = defineSecret("GEMINI_API_KEY"); // For AI summarization

// Communication Helpers
const logCommunication = async (data: {
  from: string;
  to: string | string[];
  subject: string;
  body: string;
  type: 'sent' | 'received';
  metadata: any;
  threadId?: string;
  timestamp?: Date;
}) => {
  const db = getDB();
  const metadata = { ...(data.metadata || {}) };

  // 1. Enrich LPO Name if missing
  if (metadata.parentId && !metadata.lpoName) {
    try {
      const lpoDoc = await db.collection("companies").doc(metadata.parentId).get();
      if (lpoDoc.exists) {
        metadata.lpoName = lpoDoc.data()?.name || lpoDoc.data()?.companyName;
      }
    } catch (e) {
      console.error("[Enrichment] LPO error:", e);
    }
  }

  // 2. Enrich Customer Name (Company Name) if missing
  if (metadata.customerId && !metadata.companyName) {
    try {
      const cid = metadata.customerId;
      const cidStr = cid.toString();
      const cidNum = parseInt(cidStr);

      let custData: any = null;

      if (metadata.parentId) {
        // Look in LPO subcollection
        const custQuery = db.collection("companies").doc(metadata.parentId).collection("customers");
        let custSnap = await custQuery.where("companyId", "in", [cidStr, cidNum]).limit(1).get();
        if (custSnap.empty) {
          custSnap = await custQuery.where("customerInternalId", "in", [cidStr, cidNum]).limit(1).get();
        }
        if (!custSnap.empty) {
          custData = custSnap.docs[0].data();
        }
      } else {
        // Look in top-level customers collection
        const custDoc = await db.collection("customers").doc(cidStr).get();
        if (custDoc.exists) {
          custData = custDoc.data();
        }
      }

      if (custData) {
        metadata.companyName = custData.companyName || custData.company_name;
      }
    } catch (e) {
      console.error("[Enrichment] Customer error:", e);
    }
  }

  await db.collection("communications").add({
    ...data,
    metadata,
    timestamp: data.timestamp || admin.firestore.FieldValue.serverTimestamp(),
    processedAt: admin.firestore.FieldValue.serverTimestamp(),
    threadId: data.threadId || `thread_${Date.now()}`
  });
};

const injectMetadataTag = (html: string, metadata: any) => {
  if (!metadata) return html;
  const tag = `\n<!-- LPO_CONNECT_METADATA: ${JSON.stringify(metadata)} -->`;
  return html + tag;
};

function extractStringId(refOrString: any): string | undefined {
  if (!refOrString) return undefined;
  if (typeof refOrString === 'string') return refOrString;
  if (typeof refOrString === 'object' && refOrString.id) return refOrString.id;
  return String(refOrString);
}

// Logic: onJobRequestCreated (Email Automation / ProspectPlus Integration)
export const onJobRequestCreated = onDocumentCreated({
  document: "requests/{requestId}",
  database: "(default)",
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (event) => {
  const snapshot = event.data;
  const requestId = event.params.requestId;
  console.log(`[Trigger Check] onJobRequestCreated triggered for ID: ${requestId}`);

  if (!snapshot) {
    console.error(`[Trigger Error] No snapshot data for request ${requestId}`);
    return;
  }
  
  const afterData = snapshot.data();
  if (!afterData) return;

  const uid = afterData.uid;
  const db = getDB();
  let leadId = afterData.customer_id;

  let userFirstName = "";
  let userLastName = "";
  let userEmail = "";
  let userPhone = "";

  if (uid) {
    try {
      const userDoc = await db.collection("users").doc(uid).get();
      if (userDoc.exists) {
        const userData = userDoc.data();
        leadId = leadId || userData?.customer_id;
        userFirstName = userData?.first_name || "";
        userLastName = userData?.last_name || "";
        userEmail = userData?.email || "";
        userPhone = userData?.mobile || "";
      }
    } catch (err) {
      console.error("[onJobRequestCreated] Error getting user:", err);
    }
  }

  let needsUpdate = false;
  const updatedCustomer = { ...(afterData.customer || {}) };

  if (userEmail && updatedCustomer.email !== userEmail) {
    updatedCustomer.email = userEmail;
    needsUpdate = true;
  }
  if (userPhone && updatedCustomer.phone !== userPhone) {
    updatedCustomer.phone = userPhone;
    needsUpdate = true;
  }
  if (userFirstName && updatedCustomer.firstName !== userFirstName) {
    updatedCustomer.firstName = userFirstName;
    needsUpdate = true;
  }
  if (userLastName && updatedCustomer.lastName !== userLastName) {
    updatedCustomer.lastName = userLastName;
    needsUpdate = true;
  }

  if (needsUpdate) {
    try {
      await snapshot.ref.update({ customer: updatedCustomer });
      console.log(`[onJobRequestCreated] Updated customer fields for request ${requestId}`);
    } catch (err) {
      console.error("[onJobRequestCreated] Error updating request customer fields:", err);
    }
  }

  if (!leadId) {
    console.warn(`[onJobRequestCreated] No leadId found for job request ${requestId}.`);
  }

  /*
    const customerEmail = afterData.customer?.email;
    const companyName = data.customer?.company || "Unknown Company";
    const firstName = data.customer?.firstName || "there";
    const serviceType = data.service || "Standard Service";
    const date = data.date || "To be confirmed";
  
    if (!customerEmail) {
      console.warn(`No customer email found for request ${requestId}. Skipping email confirmation.`);
      return;
    }
  
    console.log(`[Email Automation] Preparing confirmation for ${customerEmail} (Request: ${requestId})`);
  
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: "bookings@localmile.plus",
        pass: gmailAppPassword.value(),
      },
    });
  
    // Format service name for display
    const displayService = typeof serviceType === 'string' 
      ? serviceType.replace(/-/g, ' ').toUpperCase() 
      : "SERVICE REQUESTED";
  
    const mailOptions = {
      from: '"LocalMile.Plus Bookings" <localmile@mailplus.com.au>',
      to: customerEmail,
      replyTo: "bookings@localmile.plus",
      subject: `Booking Confirmation: ${companyName} (${displayService})`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <style>
            .email-container {
              font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
              max-width: 600px;
              margin: 0 auto;
              background-color: #ffffff;
              border-radius: 12px;
              overflow: hidden;
              box-shadow: 0 4px 15px rgba(0,0,0,0.05);
              border: 1px solid #f0f0f0;
            }
            .header {
              background-color: #095c7b;
              padding: 40px 20px;
              text-align: center;
            }
            .header h1 {
              color: #ffffff;
              margin: 0;
              font-size: 24px;
              font-weight: 300;
              letter-spacing: 1px;
            }
            .header span {
              color: #EAF044;
              font-weight: bold;
            }
            .content {
              padding: 40px 30px;
              color: #333333;
              line-height: 1.6;
            }
            .greeting {
              font-size: 18px;
              margin-bottom: 20px;
              color: #095c7b;
            }
            .job-details {
              background-color: #f8fafb;
              border-radius: 8px;
              padding: 25px;
              margin: 30px 0;
              border-left: 4px solid #EAF044;
            }
            .detail-row {
              margin-bottom: 12px;
              display: flex;
            }
            .detail-label {
              font-weight: bold;
              width: 120px;
              color: #666;
              font-size: 13px;
              text-transform: uppercase;
            }
            .detail-value {
              color: #095c7b;
              font-weight: 600;
            }
            .button-container {
              text-align: center;
              margin: 40px 0;
            }
            .btn-primary {
              background-color: #EAF044;
              color: #095c7b;
              padding: 16px 32px;
              text-decoration: none;
              font-weight: bold;
              border-radius: 8px;
              display: inline-block;
              transition: background 0.3s;
              box-shadow: 0 4px 12px rgba(234, 240, 68, 0.3);
            }
            .footer {
              background-color: #f4f7f8;
              padding: 30px;
              text-align: center;
              font-size: 12px;
              color: #999;
            }
            .footer p {
              margin: 5px 0;
            }
            .social-links {
              margin-top: 20px;
            }
          </style>
        </head>
        <body>
          <div class="email-container">
            <div class="header">
              <h1>LocalMile<span>.Plus</span></h1>
            </div>
            <div class="content">
              <div class="greeting">Booking Received</div>
              <p>Hello ${firstName},</p>
              <p>Thank you for choosing LocalMile.Plus. We have received your job request for <strong>${companyName}</strong> and it is currently being processed by our dispatch team.</p>
              
              <div class="job-details">
                <div class="detail-row">
                  <span class="detail-label">Reference:</span>
                  <span class="detail-value">#${requestId.substring(0, 8).toUpperCase()}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">Service:</span>
                  <span class="detail-value">${displayService}</span>
                </div>
                <div class="detail-row">
                  <span class="detail-label">Date:</span>
                  <span class="detail-value">${date}</span>
                </div>
              </div>
  
              <p>You can track the live status of your request, view logistics details, or chat directly with your operator through our portal.</p>
              
              <!--
              <div class="button-container">
                <a href="https://localmile-plus.web.app/request/${requestId}" class="btn-primary">
                  VIEW JOB DETAILS
                </a>
              </div>
              -->
  
              <p style="font-size: 14px; color: #666;">If you need to make any urgent changes, please reply to this email or use the chat feature in the portal.</p>
            </div>
            <div class="footer">
              <p><strong>LocalMile.Plus</strong> | Premium Logistics Solutions</p>
              <p>Powered by MailPlus Australia</p>
              <p style="margin-top: 15px;">&copy; ${new Date().getFullYear()} LocalMile.Plus. All rights reserved.</p>
            </div>
          </div>
        </body>
        </html>
      `,
    };
  
    try {
      const info = await transporter.sendMail(mailOptions);
      console.log(`[Email Success] Confirmation sent to ${customerEmail}. Message ID: ${info.messageId}`);
    } catch (error) {
      console.error(`[Email Error] Failed to send confirmation to ${customerEmail}:`, error);
      // Log more details if it's an auth error
      if (error instanceof Error && error.message.includes('Invalid login')) {
        console.error("CRITICAL: Gmail SMTP Authentication failed. Please verify the GMAIL_APP_PASSWORD secret.");
      }
    }
  */
});

// Logic: onJobCreated (ProspectPlus Integration)
export const onJobCreated = onDocumentCreated({
  document: "jobs/{jobId}",
  database: "(default)",
  secrets: [prospectplusApiKey],
}, async (event) => {
  const snapshot = event.data;
  const jobId = event.params.jobId;

  if (!snapshot) return;
  const afterData = snapshot.data();
  if (!afterData) return;

  const uid = afterData.uid;
  const db = getDB();
  let leadId = extractStringId(afterData.customer_id);

  if (!leadId && uid) {
    try {
      const userDoc = await db.collection("users").doc(uid).get();
      if (userDoc.exists) {
        leadId = extractStringId(userDoc.data()?.customer_id);
      }
    } catch (err) {
      console.error("[onJobCreated] Error getting user customer_id:", err);
    }
  }

  if (leadId) {
    const pickupStop = afterData.stops?.find((s: any) => s.type === "pickup");
    const deliveryStop = afterData.stops?.find((s: any) => s.type === "delivery");
    const pickupSuburb = pickupStop?.suburb || "";
    const deliverySuburb = deliveryStop?.suburb || "";
    const price = afterData.serviceRate || (afterData.service === "round-trip" ? "20.00" : "10.00");

    let prospectPlusData: any = null;
    try {
      const response = await fetch(`https://prospectplus.com.au/api/localmile/jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": prospectplusApiKey.value()
        },
        body: JSON.stringify({
          leadId,
          jobId: jobId,
          service: afterData.service || "Outgoing Mail Lodgement",
          pickupSuburb,
          deliverySuburb,
          price
        })
      });

      if (!response.ok) {
        console.error("[onJobCreated] Failed to push created job:", await response.text());
      } else {
        prospectPlusData = await response.json();
        console.log(`[onJobCreated] Successfully logged created job for leadId ${leadId}:`, prospectPlusData);
      }
    } catch (error) {
      console.error("[onJobCreated] Error pushing created job:", error);
    }

    // Send 1st Job Notification email to Account Manager via ProspectPlus Email API
    // Must be sent ONLY at the customer/company level, not contact level
    try {
      let userData: any = null;
      let userRef: any = null;
      if (uid) {
        userRef = db.collection("users").doc(uid);
        const userDoc = await userRef.get();
        if (userDoc.exists) {
          userData = userDoc.data();
        }
      }

      // Check user role: If created by an internal user/admin (not customer), skip customer 1st job email
      const isCustomerRole = !userData || userData?.role === "customer";
      if (!isCustomerRole) {
        console.log(`[onJobCreated] User role is ${userData?.role}, not customer. Skipping 1st job email.`);
      } else {
        const customerId = extractStringId(userData?.customer_id) || extractStringId(afterData.customer_id) || leadId;

        let compDoc: any = null;
        let compData: any = null;
        let compRef: any = null;

        if (customerId) {
          compRef = db.collection("companies").doc(customerId);
          compDoc = await compRef.get();
          if (compDoc.exists) {
            compData = compDoc.data() || {};
          } else if (userData?.companyId || userData?.company_id) {
            const fallbackCompId = String(userData.companyId || userData.company_id);
            const compById = await db.collection("companies").doc(fallbackCompId).get();
            if (compById.exists) {
              compData = compById.data() || {};
              compRef = db.collection("companies").doc(fallbackCompId);
            }
          }
        }

        // GUARD 1: If company already had 1st job email sent, skip immediately
        if (compData?.firstJobEmailSent === true) {
          console.log(`[onJobCreated] 1st job email already previously sent for customer/company ${customerId}. Skipping.`);
        }
        // GUARD 2: If ProspectPlus webhook confirmed this is NOT the 1st job, skip immediately
        else if (prospectPlusData && prospectPlusData.isFirstJob === false) {
          console.log(`[onJobCreated] ProspectPlus confirmed this is NOT the 1st job for customer ${customerId || leadId} (Total jobs: ${prospectPlusData.jobCount}). Skipping 1st job email.`);
          if (compRef) {
            await compRef.set({ firstJobEmailSent: true }, { merge: true });
          }
        }
        else {
          // GUARD 3: Check LocalMile jobs collection for existing customer jobs
          let hasPriorJobs = false;
          if (customerId) {
            try {
              const existingJobsSnap = await db.collection("jobs")
                .where("customer_id", "==", customerId)
                .limit(2)
                .get();

              const otherJobs = existingJobsSnap.docs.filter((d: any) => d.id !== jobId);
              if (otherJobs.length > 0) {
                hasPriorJobs = true;
                console.log(`[onJobCreated] Customer ${customerId} already has prior jobs in LocalMile. Skipping 1st job email.`);
                if (compRef) {
                  await compRef.set({ firstJobEmailSent: true }, { merge: true });
                }
              }
            } catch (jobQueryErr) {
              console.error("[onJobCreated] Error checking existing customer jobs:", jobQueryErr);
            }
          }

          if (!hasPriorJobs) {
            console.log(`[onJobCreated] Legitimate 1st job created for customer ${customerId || uid} (Lead: ${leadId}). Fetching lead details for notification...`);

            let franchiseeEmail = "";
            let amEmail = "";
            let amName = "Account Manager";
            let companyName = afterData.customer?.company || userData?.company || compData?.companyName || compData?.name || "Valued Customer";
            let contactName = `${afterData.customer?.firstName || userData?.first_name || ''} ${afterData.customer?.lastName || userData?.last_name || ''}`.trim() || "Customer";
            let contactEmail = afterData.customer?.email || userData?.email || "";
            let contactPhone = afterData.customer?.phone || afterData.customer?.mobile || userData?.mobile || userData?.phone || compData?.customerPhone || compData?.phone || "";

            if (compData) {
              companyName = compData.companyName || compData.name || companyName;

              // Get value of account manager email from accountManagerEmail field
              if (compData.accountManagerEmail) {
                amEmail = compData.accountManagerEmail.toString().trim();
              } else if (compData.amEmail) {
                amEmail = compData.amEmail.toString().trim();
              }

              // Get value of franchisee email from franchiseeEmail field
              if (compData.franchiseeEmail) {
                franchiseeEmail = compData.franchiseeEmail.toString().trim();
              } else if (compData.customerServiceEmail) {
                franchiseeEmail = compData.customerServiceEmail.toString().trim();
              }
            }

            // Fallbacks from LocalMile Plus customer user profile if still not found
            if (!amEmail && userData?.accountManagerEmail) {
              amEmail = userData.accountManagerEmail;
            }
            if (!franchiseeEmail && userData?.franchiseeEmail) {
              franchiseeEmail = userData.franchiseeEmail;
            }

            // TO: companies.franchiseeEmail, companies.accountManagerEmail
            const toArrayRaw = [franchiseeEmail, amEmail]
              .map(e => e.trim().toLowerCase())
              .filter(Boolean);
            
            const targetRecipient = Array.from(new Set(toArrayRaw)).join(",") || "fiona.harrison@mailplus.com.au";

            // CC: fiona.harrison@mailplus.com.au, luke.forbes@mailplus.com.au
            const defaultCc = ["fiona.harrison@mailplus.com.au", "luke.forbes@mailplus.com.au"];
            const toListLower = targetRecipient.split(",").map(e => e.trim().toLowerCase());
            const ccRecipients = Array.from(
              new Set(
                defaultCc.filter(e => !toListLower.includes(e.trim().toLowerCase()))
              )
            );

            const displayService = typeof afterData.service === "string"
              ? afterData.service.replace(/-/g, " ").toUpperCase()
              : "Standard Service";

            const jobRefStr = jobId.substring(0, 8).toUpperCase();
            const createdDateStr = new Date().toLocaleDateString("en-AU", {
              weekday: "long",
              day: "numeric",
              month: "long",
              year: "numeric"
            });

            let jobDateStr = "To be confirmed";
            if (afterData.date) {
              try {
                const parsedDate = new Date(afterData.date.includes("T") ? afterData.date : `${afterData.date}T00:00:00`);
                if (!isNaN(parsedDate.getTime())) {
                  jobDateStr = parsedDate.toLocaleDateString("en-AU", {
                    weekday: "long",
                    day: "numeric",
                    month: "long",
                    year: "numeric"
                  });
                } else {
                  jobDateStr = afterData.date;
                }
              } catch (e) {
                jobDateStr = afterData.date;
              }
            }

            const emailHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MailPlus - 1st Job Created</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&amp;display=swap" rel="stylesheet" />
  <style>
    body, html {
      margin: 0;
      padding: 0;
      width: 100% !important;
      -webkit-text-size-adjust: 100%;
      -ms-text-size-adjust: 100%;
    }
    img {
      border: 0;
      outline: none;
      text-decoration: none;
      -ms-interpolation-mode: bicubic;
    }
    @media screen and (max-width: 600px) {
      .email-container {
        width: 100% !important;
        max-width: 100% !important;
        border-radius: 8px !important;
      }
      .content-cell {
        padding: 30px 20px !important;
      }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; width: 100% !important; background-color: #f4f7f8; font-family: 'Inter', system-ui, -apple-system, sans-serif;">
  <table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f4f7f8; padding: 20px 0; width: 100%;">
    <tr>
      <td align="center">
        <table class="email-container" align="center" border="0" cellpadding="0" cellspacing="0" width="600" style="max-width: 600px; width: 100%; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 24px rgba(9, 92, 123, 0.06);">
          
          <tr>
            <td class="content-cell" style="padding: 45px 35px; color: #2d3748; font-size: 15px; line-height: 1.6; font-family: 'Inter', system-ui, -apple-system, sans-serif;">
              
              <div class="greeting" style="font-size: 20px; color: #095c7b; font-weight: 700; margin-bottom: 16px; letter-spacing: -0.5px; font-family: 'Inter', system-ui, -apple-system, sans-serif;">
                Hi ${amName},
              </div>
              
              <p style="margin: 0 0 16px; font-size: 15px; color: #2d3748; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.6;">
                Great news! <strong>${companyName}</strong> has just booked their <strong>1st job</strong> on LocalMile.Plus.
              </p>

              <div style="background-color: #f8fafb; border-radius: 8px; padding: 20px 24px; margin: 24px 0; border: 1px solid #e2e8f0; border-left: 4px solid #095c7b;">
                <div style="font-size: 14px; font-weight: 700; color: #095c7b; margin-bottom: 12px; text-transform: uppercase; letter-spacing: 0.5px;">Job Details</div>
                
                <table border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 14px; color: #2d3748;">
                  <tr>
                    <td style="padding: 6px 0; color: #718096; width: 140px; font-weight: 500;">Customer / Company:</td>
                    <td style="padding: 6px 0; font-weight: 600; color: #1a202c;">${companyName}</td>
                  </tr>
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Contact Name:</td>
                    <td style="padding: 6px 0; font-weight: 500; color: #2d3748;">${contactName}</td>
                  </tr>
                  ${contactEmail ? `<tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Contact Email:</td>
                    <td style="padding: 6px 0; color: #095c7b;">${contactEmail}</td>
                  </tr>` : ''}
                  ${contactPhone ? `<tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Contact Phone:</td>
                    <td style="padding: 6px 0; font-weight: 500; color: #2d3748;">${contactPhone}</td>
                  </tr>` : ''}
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Job Reference:</td>
                    <td style="padding: 6px 0; font-weight: 600; font-family: monospace; color: #1a202c;">#${jobRefStr}</td>
                  </tr>
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Service Type:</td>
                    <td style="padding: 6px 0; font-weight: 500; color: #2d3748;">${displayService}</td>
                  </tr>
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Route / Suburbs:</td>
                    <td style="padding: 6px 0; font-weight: 500; color: #2d3748;">${pickupSuburb || 'Site'} &rarr; ${deliverySuburb || 'Destination'}</td>
                  </tr>
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Scheduled Job Date:</td>
                    <td style="padding: 6px 0; font-weight: 600; color: #1a202c;">${jobDateStr}</td>
                  </tr>
                  <tr>
                    <td style="padding: 6px 0; color: #718096; font-weight: 500;">Creation Date:</td>
                    <td style="padding: 6px 0; font-weight: 500; color: #2d3748;">${createdDateStr}</td>
                  </tr>
                </table>
              </div>
              
              <p style="margin: 0 0 16px; font-size: 15px; color: #2d3748; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.6;">
                As the assigned Account Manager, please feel free to reach out to the customer to support them through their onboarding and first delivery experience.
              </p>

              <p style="margin: 0 0 6px; font-size: 15px; color: #2d3748; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.6;">
                Kind regards,
              </p>
              
              <p style="margin: 0; font-size: 15px; color: #2d3748; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.6;">
                <strong style="font-weight: 700; color: #2d3748;">MailPlus Customer Service Team</strong>
              </p>

            </td>
          </tr>

          <tr>
            <td align="center" style="background-color: #095c7b; padding: 25px 20px; text-align: center;">
              <img
                src="https://lh3.googleusercontent.com/d/1hhLMkl8NmyhkhDT9jDg9AYIhbIRsjQQD"
                alt="MailPlus Logo"
                width="135"
                style="display: inline-block; vertical-align: middle; border: 0; outline: none; text-decoration: none; max-height: 42px; width: auto;"
              />
            </td>
          </tr>

          <tr>
            <td align="center" style="background-color: #f8fafb; padding: 30px 20px; text-align: center; border-top: 1px solid #edf2f7; font-size: 12px; color: #718096; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.5;">
              <p style="margin: 0 0 6px; font-size: 12px; font-family: 'Inter', system-ui, -apple-system, sans-serif;">
                <strong style="font-weight: 700; color: #4a5568;">MailPlus</strong> | Business logistics, made simple.
              </p>
              <p style="margin: 0 0 15px; font-size: 12px; font-family: 'Inter', system-ui, -apple-system, sans-serif;">
                Powered by MailPlus Australia
              </p>
              <p style="margin: 0; font-size: 11px; color: #a0aec0; font-family: 'Inter', system-ui, -apple-system, sans-serif; line-height: 1.5;">
                &copy; ${new Date().getFullYear()} MailPlus. All rights reserved.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

            const emailSubject = `1st Job Created: ${companyName} (Ref: #${jobRefStr})`;
            const ccStr = ccRecipients.join(',');

            console.log(`[onJobCreated] Sending 1st job email to ${targetRecipient} (CC: ${ccStr}) via ProspectPlus API...`);
            const sendEmailRes = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': prospectplusApiKey.value()
              },
              body: JSON.stringify({
                to: targetRecipient,
                cc: ccStr,
                subject: emailSubject,
                html: emailHtml,
                from: 'localmile@mailplus.com.au',
                metadata: {
                  customerId: leadId,
                  jobId: jobId,
                  type: '1st_job_created'
                }
              })
            });

            if (!sendEmailRes.ok) {
              console.error("[onJobCreated] Failed to send 1st job email via ProspectPlus:", await sendEmailRes.text());
            } else {
              const nowIso = new Date().toISOString();
              if (compRef) {
                await compRef.set({ firstJobEmailSent: true, firstJobEmailSentAt: nowIso }, { merge: true });
              }
              if (userRef) {
                await userRef.set({ firstJobEmailSent: true }, { merge: true });
              }
              console.log("[onJobCreated] Successfully sent 1st job email via ProspectPlus API and marked firstJobEmailSent on company.");
            }

            // Attach email to ProspectPlus Firestore database (companies or leads collection subcollection emails)
            if (leadId) {
              try {
                let prospectDb: admin.firestore.Firestore;
                try {
                  prospectDb = admin.app("prospectplus").firestore();
                } catch {
                  prospectDb = admin.initializeApp({
                    projectId: "mailplus-outbound-leads-crm"
                  }, "prospectplus").firestore();
                }

                const emailLogPayload = {
                  subject: emailSubject,
                  bodyHtml: emailHtml,
                  sentAt: new Date().toISOString(),
                  sender: 'localmile@mailplus.com.au',
                  recipient: targetRecipient,
                  cc: ccStr,
                  status: 'delivered',
                  type: '1st_job_created',
                  jobId: jobId,
                  companyName: companyName
                };

                const compDoc = await prospectDb.collection("companies").doc(leadId).get();
                if (compDoc.exists) {
                  await prospectDb.collection("companies").doc(leadId).collection("emails").add(emailLogPayload);
                  console.log(`[onJobCreated] Successfully attached email log to ProspectPlus companies/${leadId}/emails`);
                } else {
                  await prospectDb.collection("leads").doc(leadId).collection("emails").add(emailLogPayload);
                  console.log(`[onJobCreated] Successfully attached email log to ProspectPlus leads/${leadId}/emails`);
                }
              } catch (dbAttachErr) {
                console.error("[onJobCreated] Error attaching email log to ProspectPlus database:", dbAttachErr);
              }
            }
          }
        }
      }
    } catch (emailErr) {
      console.error("[onJobCreated] Error in 1st job email notification:", emailErr);
    }
  } else {
    console.warn(`[onJobCreated] No leadId found for job ${jobId}. Skipping ProspectPlus API call.`);
  }
});

// Logic: onScheduledJobCreated (Notify Franchisee when a schedule job is created by a customer)
export const onScheduledJobCreated = onDocumentCreated({
  document: "scheduled_jobs/{scheduledJobId}",
  database: "(default)",
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (event) => {
  const snapshot = event.data;
  const scheduledJobId = event.params.scheduledJobId;
  console.log(`[onScheduledJobCreated] Triggered for ID: ${scheduledJobId}`);

  if (!snapshot) return;
  const afterData = snapshot.data();
  if (!afterData) return;

  const db = getDB();
  const uid = afterData.uid;

  let customerId = extractStringId(afterData.customer_id) || extractStringId(afterData.customer?.id);
  let parentId = extractStringId(afterData.parent_id);
  let franchiseeEmail = afterData.franchiseeEmail || afterData.operatorEmail || "";
  let userEmail = afterData.customer?.email || "";
  let companyNameFromUser = "";

  if (uid) {
    try {
      const userDoc = await db.collection("users").doc(uid).get();
      if (userDoc.exists) {
        const uData = userDoc.data();
        customerId = customerId || extractStringId(uData?.customer_id);
        parentId = parentId || extractStringId(uData?.parent_id);
        franchiseeEmail = franchiseeEmail || uData?.franchiseeEmail || "";
        userEmail = userEmail || uData?.email || "";
        companyNameFromUser = uData?.company || uData?.companyName || "";
      }
    } catch (err) {
      console.error("[onScheduledJobCreated] Error fetching user:", err);
    }
  }

  // Look up companies document using customer_id (and parent_id fallback) to get franchiseeEmail
  let companyName = afterData.customer?.company || companyNameFromUser || "";

  if (customerId) {
    try {
      const companyDoc = await db.collection("companies").doc(customerId).get();
      if (companyDoc.exists) {
        const companyData = companyDoc.data() || {};
        franchiseeEmail = companyData.franchiseeEmail || companyData.customerServiceEmail || companyData.email || companyData.contactEmail || franchiseeEmail;
        companyName = companyName || companyData.companyName || companyData.name || "Valued Customer";
        parentId = parentId || extractStringId(companyData.parent_id) || extractStringId(companyData.parentId);
      } else {
        console.warn(`[onScheduledJobCreated] Company document not found for customer_id: ${customerId}`);
      }
    } catch (err) {
      console.error(`[onScheduledJobCreated] Error fetching company doc ${customerId}:`, err);
    }
  }

  if (!franchiseeEmail && parentId) {
    try {
      const parentDoc = await db.collection("companies").doc(parentId).get();
      if (parentDoc.exists) {
        const parentData = parentDoc.data() || {};
        franchiseeEmail = parentData.franchiseeEmail || parentData.customerServiceEmail || parentData.email || parentData.contactEmail || "";
      }
    } catch (err) {
      console.error(`[onScheduledJobCreated] Error fetching parent company doc ${parentId}:`, err);
    }
  }

  companyName = companyName || "Valued Customer";
  const primaryRecipient = franchiseeEmail ? franchiseeEmail.trim() : "dispatcher@mailplus.com.au";
  const ccRecipient = (franchiseeEmail && franchiseeEmail.trim().toLowerCase() !== "dispatcher@mailplus.com.au") ? "dispatcher@mailplus.com.au" : undefined;

  console.log(`[onScheduledJobCreated] Sending schedule notification to: ${primaryRecipient} (CC: ${ccRecipient || "none"}) for company: ${companyName}`);

  // Format Days / Frequency
  const rawFrequency = afterData.frequency;
  let daysFormatted = "N/A";
  if (Array.isArray(rawFrequency)) {
    const dayMap: Record<string, string> = {
      'Mon': 'Monday',
      'Tue': 'Tuesday',
      'Wed': 'Wednesday',
      'Thu': 'Thursday',
      'Fri': 'Friday',
      'Sat': 'Saturday',
      'Sun': 'Sunday'
    };
    daysFormatted = rawFrequency.map((d: string) => dayMap[d] || d).join(', ');
  } else if (typeof rawFrequency === 'string') {
    daysFormatted = rawFrequency;
  }

  // Format Start Date
  const rawStartDate = afterData.startDate || afterData.date || "N/A";
  let startDateFormatted = rawStartDate;
  if (rawStartDate !== "N/A" && typeof rawStartDate === 'string') {
    try {
      const d = new Date(rawStartDate);
      if (!isNaN(d.getTime())) {
        startDateFormatted = d.toLocaleDateString('en-AU', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      }
    } catch {
      // keep original string
    }
  }

  // Format Service Name
  const serviceRaw = afterData.service || "Scheduled Service";
  const displayService = typeof serviceRaw === 'string'
    ? serviceRaw.replace(/-/g, ' ').toUpperCase()
    : "SCHEDULED SERVICE";

  // Pickup & Delivery location details
  const pickupStop = afterData.stops?.find((s: any) => s.type === "pickup");
  const deliveryStop = afterData.stops?.find((s: any) => s.type === "delivery");
  const pickupAddress = pickupStop?.address || pickupStop?.fullAddress || "";
  const deliveryAddress = deliveryStop?.address || deliveryStop?.fullAddress || "";

  const subject = `NEW SCHEDULED JOB: ${companyName} - ${displayService}`;
  const htmlContent = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #2d3748; background-color: #f4f7f8; margin: 0; padding: 20px; }
        .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 15px rgba(0,0,0,0.05); }
        .header { background-color: #095c7b; padding: 25px; text-align: center; color: #ffffff; }
        .header h2 { margin: 0; font-size: 22px; font-weight: 700; }
        .content { padding: 30px; }
        .details-card { background-color: #f8fafb; border-left: 4px solid #095c7b; border-radius: 6px; padding: 18px 20px; margin: 20px 0; border-top: 1px solid #e2e8f0; border-right: 1px solid #e2e8f0; border-bottom: 1px solid #e2e8f0; }
        .details-table { width: 100%; border-collapse: collapse; }
        .details-table td { padding: 8px 0; font-size: 14px; }
        .details-table td.label { font-weight: 600; color: #4a5568; width: 40%; }
        .details-table td.value { color: #1a202c; font-weight: 500; }
        .footer { background-color: #f8fafb; padding: 15px; text-align: center; font-size: 12px; color: #718096; border-top: 1px solid #e2e8f0; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h2>New Job Schedule Notification</h2>
        </div>
        <div class="content">
          <p>Hello Franchisee & Dispatch Team,</p>
          <p>A new recurring job schedule has been created for <strong>${companyName}</strong>.</p>
          
          <div class="details-card">
            <table class="details-table">
              <tr>
                <td class="label">Company Name:</td>
                <td class="value"><strong>${companyName}</strong></td>
              </tr>
              <tr>
                <td class="label">Service Scheduled:</td>
                <td class="value"><strong>${displayService}</strong></td>
              </tr>
              <tr>
                <td class="label">Scheduled Days:</td>
                <td class="value"><strong>${daysFormatted}</strong></td>
              </tr>
              <tr>
                <td class="label">Start Date:</td>
                <td class="value"><strong>${startDateFormatted}</strong></td>
              </tr>
              ${pickupAddress ? `<tr><td class="label">Pickup Location:</td><td class="value">${pickupAddress}</td></tr>` : ''}
              ${deliveryAddress ? `<tr><td class="label">Delivery Location:</td><td class="value">${deliveryAddress}</td></tr>` : ''}
              ${userEmail ? `<tr><td class="label">Customer Email:</td><td class="value">${userEmail}</td></tr>` : ''}
            </table>
          </div>

          <p>Please log in to LocalMile.Plus portal to manage or review this schedule.</p>
        </div>
        <div class="footer">
          <p>&copy; LocalMile.Plus &bull; MailPlus System Notification</p>
        </div>
      </div>
    </body>
    </html>
  `;

  // 1. Send via ProspectPlus Email API (automatically attaches email to lead/company profile in ProspectPlus CRM)
  let sentViaApi = false;
  try {
    console.log(`[onScheduledJobCreated] Sending email to ${primaryRecipient} (CC: ${ccRecipient || "none"}) via ProspectPlus API...`);
    const sendEmailRes = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        to: primaryRecipient,
        ...(ccRecipient ? { cc: ccRecipient } : {}),
        replyTo: 'localmile@mailplus.com.au',
        subject: subject,
        html: htmlContent,
        from: 'localmile@mailplus.com.au',
        metadata: {
          customerId: customerId || '',
          scheduledJobId: scheduledJobId,
          type: 'scheduled_job_created'
        }
      })
    });

    if (sendEmailRes.ok) {
      sentViaApi = true;
      console.log("[onScheduledJobCreated] Successfully sent & logged scheduled job email via ProspectPlus API.");
    } else {
      console.error("[onScheduledJobCreated] ProspectPlus API send-email failed:", await sendEmailRes.text());
    }
  } catch (apiErr) {
    console.error("[onScheduledJobCreated] Error sending email via ProspectPlus API:", apiErr);
  }

  // 2. Fallback to direct Nodemailer transport if ProspectPlus API send failed
  if (!sentViaApi) {
    try {
      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: "bookings@localmile.plus",
          pass: gmailAppPassword.value(),
        },
      });

      await transporter.sendMail({
        from: '"LocalMile.Plus Bookings" <localmile@mailplus.com.au>',
        to: primaryRecipient,
        ...(ccRecipient ? { cc: [ccRecipient] } : {}),
        replyTo: "localmile@mailplus.com.au",
        subject: subject,
        html: htmlContent
      });
      console.log(`[onScheduledJobCreated] Email sent via direct Nodemailer fallback to ${primaryRecipient}`);
    } catch (emailErr) {
      console.error(`[onScheduledJobCreated] Failed to send email via Nodemailer fallback:`, emailErr);
    }
  }

  // 3. Attach directly to ProspectPlus Database (leads or companies collection subcollection)
  if (customerId) {
    try {
      let prospectDb: admin.firestore.Firestore;
      try {
        prospectDb = admin.app("prospectplus").firestore();
      } catch {
        prospectDb = admin.initializeApp({
          projectId: "mailplus-outbound-leads-crm"
        }, "prospectplus").firestore();
      }

      const emailLogPayload = {
        subject: subject,
        bodyHtml: htmlContent,
        sentAt: new Date().toISOString(),
        sender: 'localmile@mailplus.com.au',
        recipient: primaryRecipient,
        cc: ccRecipient || '',
        status: 'delivered',
        type: 'scheduled_job_created',
        scheduledJobId: scheduledJobId,
        companyName: companyName
      };

      // Attach to leads collection in ProspectPlus DB
      const leadDoc = await prospectDb.collection("leads").doc(customerId).get();
      if (leadDoc.exists) {
        await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
        console.log(`[onScheduledJobCreated] Successfully attached email to ProspectPlus leads/${customerId}/emails`);
      } else {
        const compDoc = await prospectDb.collection("companies").doc(customerId).get();
        if (compDoc.exists) {
          await prospectDb.collection("companies").doc(customerId).collection("emails").add(emailLogPayload);
          console.log(`[onScheduledJobCreated] Successfully attached email to ProspectPlus companies/${customerId}/emails`);
        } else {
          await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
          console.log(`[onScheduledJobCreated] Logged email to ProspectPlus leads/${customerId}/emails (default)`);
        }
      }
    } catch (dbAttachErr) {
      console.error("[onScheduledJobCreated] Error attaching email to ProspectPlus Firestore DB:", dbAttachErr);
    }
  }

  // 4. Log local communication record in LocalMile Plus database
  try {
    await logCommunication({
      from: "bookings@localmile.plus",
      to: ccRecipient ? [primaryRecipient, ccRecipient] : [primaryRecipient],
      subject: subject,
      body: htmlContent,
      type: "sent",
      metadata: {
        customerId,
        parentId,
        companyName,
        scheduledJobId,
        service: displayService,
        franchiseeEmail: primaryRecipient
      }
    });
  } catch (logErr) {
    console.error("[onScheduledJobCreated] Error logging local communication:", logErr);
  }
});

// Logic: onScheduledJobUpdated (Notify Franchisee & Dispatcher when a recurring visit is skipped, stopped, or frequency is updated)
export const onScheduledJobUpdated = onDocumentUpdated({
  document: "scheduled_jobs/{scheduledJobId}",
  database: "(default)",
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (event) => {
  const afterData = event.data?.after.data();
  const beforeData = event.data?.before.data();
  const scheduledJobId = event.params.scheduledJobId;

  if (!afterData || !beforeData) return;

  const db = getDB();
  const uid = afterData.uid;

  let customerId = extractStringId(afterData.customer_id) || extractStringId(afterData.customer?.id);
  let parentId = extractStringId(afterData.parent_id);
  let companyName = afterData.customer?.company || "";
  let franchiseeEmail = afterData.franchiseeEmail || afterData.operatorEmail || "";
  let userEmail = afterData.customer?.email || "";

  if (uid) {
    try {
      const userDoc = await db.collection("users").doc(uid).get();
      if (userDoc.exists) {
        const uData = userDoc.data();
        customerId = customerId || extractStringId(uData?.customer_id);
        parentId = parentId || extractStringId(uData?.parent_id);
        companyName = companyName || uData?.company || uData?.companyName || "";
        franchiseeEmail = franchiseeEmail || uData?.franchiseeEmail || "";
        userEmail = userEmail || uData?.email || "";
      }
    } catch (err) {
      console.error(`[onScheduledJobUpdated] Error fetching user ${uid}:`, err);
    }
  }

  if (customerId) {
    try {
      const companyDoc = await db.collection("companies").doc(customerId).get();
      if (companyDoc.exists) {
        const companyData = companyDoc.data() || {};
        franchiseeEmail = companyData.franchiseeEmail || companyData.customerServiceEmail || companyData.email || companyData.contactEmail || franchiseeEmail;
        companyName = companyName || companyData.companyName || companyData.name || "Valued Customer";
        parentId = parentId || extractStringId(companyData.parent_id) || extractStringId(companyData.parentId);
      }
    } catch (err) {
      console.error(`[onScheduledJobUpdated] Error fetching company ${customerId}:`, err);
    }
  }

  if (!franchiseeEmail && parentId) {
    try {
      const parentDoc = await db.collection("companies").doc(parentId).get();
      if (parentDoc.exists) {
        const parentData = parentDoc.data() || {};
        franchiseeEmail = parentData.franchiseeEmail || parentData.customerServiceEmail || parentData.email || parentData.contactEmail || "";
      }
    } catch (err) {
      console.error(`[onScheduledJobUpdated] Error fetching parent company ${parentId}:`, err);
    }
  }

  companyName = companyName || "Valued Customer";
  const primaryRecipient = franchiseeEmail ? franchiseeEmail.trim() : "dispatcher@mailplus.com.au";
  const ccRecipient = (franchiseeEmail && franchiseeEmail.trim().toLowerCase() !== "dispatcher@mailplus.com.au") ? "dispatcher@mailplus.com.au" : undefined;

  const rawService = afterData.service || afterData.serviceName || afterData.serviceType;
  const displayService = typeof rawService === "string" ? rawService : "Recurring Service";

  const pickupStop = afterData.stops?.find((s: any) => s.type === "pickup");
  const deliveryStop = afterData.stops?.find((s: any) => s.type === "delivery");
  const pickupAddress = pickupStop?.address || pickupStop?.fullAddress || afterData.customer?.address || "";
  const deliveryAddress = deliveryStop?.address || deliveryStop?.fullAddress || "";

  // Helper to send email via ProspectPlus API + Nodemailer fallback
  const sendEmailNotification = async (subject: string, htmlContent: string, eventType: string) => {
    let sentViaApi = false;
    try {
      console.log(`[onScheduledJobUpdated] Sending ${eventType} email to ${primaryRecipient} (CC: ${ccRecipient || 'none'}) via ProspectPlus API...`);
      const sendEmailRes = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': prospectplusApiKey.value()
        },
        body: JSON.stringify({
          to: primaryRecipient,
          ...(ccRecipient ? { cc: ccRecipient } : {}),
          replyTo: 'localmile@mailplus.com.au',
          subject: subject,
          html: htmlContent,
          from: 'localmile@mailplus.com.au',
          metadata: {
            customerId: customerId || '',
            scheduledJobId: scheduledJobId,
            type: eventType
          }
        })
      });

      if (sendEmailRes.ok) {
        sentViaApi = true;
        console.log(`[onScheduledJobUpdated] Successfully sent ${eventType} email via ProspectPlus API.`);
      } else {
        console.error(`[onScheduledJobUpdated] ProspectPlus API send-email failed for ${eventType}:`, await sendEmailRes.text());
      }
    } catch (apiErr) {
      console.error(`[onScheduledJobUpdated] Error sending ${eventType} email via ProspectPlus API:`, apiErr);
    }

    if (!sentViaApi) {
      try {
        const transporter = nodemailer.createTransport({
          service: "gmail",
          auth: {
            user: "bookings@localmile.plus",
            pass: gmailAppPassword.value(),
          },
        });

        await transporter.sendMail({
          from: '"LocalMile.Plus Bookings" <localmile@mailplus.com.au>',
          to: primaryRecipient,
          ...(ccRecipient ? { cc: [ccRecipient] } : {}),
          replyTo: "localmile@mailplus.com.au",
          subject: subject,
          html: htmlContent
        });
        console.log(`[onScheduledJobUpdated] Email sent via direct Nodemailer fallback to ${primaryRecipient}`);
      } catch (emailErr) {
        console.error(`[onScheduledJobUpdated] Failed to send email via Nodemailer fallback:`, emailErr);
      }
    }

    // Attach email log to ProspectPlus DB
    if (customerId) {
      try {
        let prospectDb: admin.firestore.Firestore;
        try {
          prospectDb = admin.app("prospectplus").firestore();
        } catch {
          prospectDb = admin.initializeApp({
            projectId: "mailplus-outbound-leads-crm"
          }, "prospectplus").firestore();
        }

        const emailLogPayload = {
          subject: subject,
          bodyHtml: htmlContent,
          sentAt: new Date().toISOString(),
          sender: 'localmile@mailplus.com.au',
          recipient: primaryRecipient,
          cc: ccRecipient || '',
          status: 'delivered',
          type: eventType,
          scheduledJobId: scheduledJobId,
          companyName: companyName
        };

        const leadDoc = await prospectDb.collection("leads").doc(customerId).get();
        if (leadDoc.exists) {
          await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
        } else {
          const compDoc = await prospectDb.collection("companies").doc(customerId).get();
          if (compDoc.exists) {
            await prospectDb.collection("companies").doc(customerId).collection("emails").add(emailLogPayload);
          } else {
            await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
          }
        }
      } catch (dbAttachErr) {
        console.error(`[onScheduledJobUpdated] Error attaching ${eventType} email to ProspectPlus DB:`, dbAttachErr);
      }
    }

    // Log local communication
    try {
      await logCommunication({
        from: "bookings@localmile.plus",
        to: ccRecipient ? [primaryRecipient, ccRecipient] : [primaryRecipient],
        subject: subject,
        body: htmlContent,
        type: "sent",
        metadata: {
          customerId,
          parentId,
          companyName,
          scheduledJobId,
          service: displayService,
          franchiseeEmail: primaryRecipient,
          eventType
        }
      });
    } catch (logErr) {
      console.error(`[onScheduledJobUpdated] Error logging local communication for ${eventType}:`, logErr);
    }
  };

  // 1. Detect New Skipped Dates
  const beforeSkipped = Array.isArray(beforeData.skippedDates) ? beforeData.skippedDates : [];
  const afterSkipped = Array.isArray(afterData.skippedDates) ? afterData.skippedDates : [];
  const newlySkippedDates = afterSkipped.filter((d: string) => !beforeSkipped.includes(d));

  for (const skippedDate of newlySkippedDates) {
    const subject = `VISIT SKIPPED: ${companyName} - ${skippedDate}`;
    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #2d3748; background-color: #f4f7f8; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 15px rgba(0,0,0,0.05); }
          .header { background-color: #d97706; padding: 25px; text-align: center; color: #ffffff; }
          .header h2 { margin: 0; font-size: 22px; font-weight: 700; }
          .content { padding: 30px; }
          .details-card { background-color: #fffbeb; border-left: 4px solid #d97706; border-radius: 6px; padding: 18px 20px; margin: 20px 0; border-top: 1px solid #fef3c7; border-right: 1px solid #fef3c7; border-bottom: 1px solid #fef3c7; }
          .details-table { width: 100%; border-collapse: collapse; }
          .details-table td { padding: 8px 0; font-size: 14px; }
          .details-table td.label { font-weight: 600; color: #4a5568; width: 40%; }
          .details-table td.value { color: #1a202c; font-weight: 500; }
          .footer { background-color: #f8fafb; padding: 15px; text-align: center; font-size: 12px; color: #718096; border-top: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h2>Recurring Service Visit Skipped</h2>
          </div>
          <div class="content">
            <p>Hello Franchisee & Dispatch Team,</p>
            <p>A recurring service visit has been marked as <strong>SKIPPED</strong> for <strong>${companyName}</strong>.</p>
            
            <div class="details-card">
              <table class="details-table">
                <tr>
                  <td class="label">Company Name:</td>
                  <td class="value"><strong>${companyName}</strong></td>
                </tr>
                <tr>
                  <td class="label">Service:</td>
                  <td class="value"><strong>${displayService}</strong></td>
                </tr>
                <tr>
                  <td class="label">Skipped Date:</td>
                  <td class="value"><strong style="color: #b45309;">${skippedDate}</strong></td>
                </tr>
                ${pickupAddress ? `<tr><td class="label">Pickup Address:</td><td class="value">${pickupAddress}</td></tr>` : ''}
                ${deliveryAddress ? `<tr><td class="label">Delivery Address:</td><td class="value">${deliveryAddress}</td></tr>` : ''}
                ${userEmail ? `<tr><td class="label">Customer Email:</td><td class="value">${userEmail}</td></tr>` : ''}
              </table>
            </div>

            <p>No job dispatch will be generated on this skipped date.</p>
          </div>
          <div class="footer">
            <p>&copy; LocalMile.Plus &bull; MailPlus System Notification</p>
          </div>
        </div>
      </body>
      </html>
    `;

    await sendEmailNotification(subject, htmlContent, "scheduled_job_skipped");
  }

  // 2. Detect Recurring Schedule Series Stopped (Immediate or Future Stop Date)
  const beforeStatus = beforeData.recurrenceStatus;
  const afterStatus = afterData.recurrenceStatus;
  const beforeStopDate = beforeData.stopDate || null;
  const afterStopDate = afterData.stopDate || null;

  const isNewlyStoppedImmediately = afterStatus === 'stopped' && beforeStatus !== 'stopped';
  const isNewlyScheduledToStop = Boolean(afterStopDate && afterStopDate !== beforeStopDate && !isNewlyStoppedImmediately);

  if (isNewlyStoppedImmediately || isNewlyScheduledToStop) {
    const rawFrequency = afterData.frequency;
    let daysFormatted = "N/A";
    if (Array.isArray(rawFrequency)) {
      daysFormatted = rawFrequency.join(", ");
    }

    const stopHeading = isNewlyStoppedImmediately
      ? "Recurring Schedule Stopped Notification"
      : "Recurring Schedule Stop Date Scheduled";
    const stopSummary = isNewlyStoppedImmediately
      ? `The recurring schedule series for <strong>${companyName}</strong> has been <strong>STOPPED</strong>${afterStopDate ? ` (effective from <strong>${afterStopDate}</strong>)` : ''}. All future visits for this recurring schedule have been cancelled.`
      : `The recurring schedule series for <strong>${companyName}</strong> has been scheduled to <strong>STOP from ${afterStopDate}</strong>. Any generated visits on or after <strong>${afterStopDate}</strong> have been cancelled.`;

    const subject = isNewlyStoppedImmediately
      ? `RECURRING SERVICE STOPPED: ${companyName} - ${displayService}`
      : `RECURRING SERVICE SCHEDULED TO STOP (${afterStopDate}): ${companyName} - ${displayService}`;

    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #2d3748; background-color: #f4f7f8; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 15px rgba(0,0,0,0.05); }
          .header { background-color: #dc2626; padding: 25px; text-align: center; color: #ffffff; }
          .header h2 { margin: 0; font-size: 22px; font-weight: 700; }
          .content { padding: 30px; }
          .details-card { background-color: #fef2f2; border-left: 4px solid #dc2626; border-radius: 6px; padding: 18px 20px; margin: 20px 0; border-top: 1px solid #fee2e2; border-right: 1px solid #fee2e2; border-bottom: 1px solid #fee2e2; }
          .details-table { width: 100%; border-collapse: collapse; }
          .details-table td { padding: 8px 0; font-size: 14px; }
          .details-table td.label { font-weight: 600; color: #4a5568; width: 40%; }
          .details-table td.value { color: #1a202c; font-weight: 500; }
          .footer { background-color: #f8fafb; padding: 15px; text-align: center; font-size: 12px; color: #718096; border-top: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h2>${stopHeading}</h2>
          </div>
          <div class="content">
            <p>Hello Franchisee & Dispatch Team,</p>
            <p>${stopSummary}</p>
            
            <div class="details-card">
              <table class="details-table">
                <tr>
                  <td class="label">Company Name:</td>
                  <td class="value"><strong>${companyName}</strong></td>
                </tr>
                <tr>
                  <td class="label">Stopped Service:</td>
                  <td class="value"><strong>${displayService}</strong></td>
                </tr>
                ${afterStopDate ? `<tr><td class="label">Stop Date:</td><td class="value"><strong style="color: #dc2626;">${afterStopDate}</strong></td></tr>` : ''}
                <tr>
                  <td class="label">Original Days:</td>
                  <td class="value"><strong>${daysFormatted}</strong></td>
                </tr>
                ${pickupAddress ? `<tr><td class="label">Pickup Address:</td><td class="value">${pickupAddress}</td></tr>` : ''}
                ${deliveryAddress ? `<tr><td class="label">Delivery Address:</td><td class="value">${deliveryAddress}</td></tr>` : ''}
                ${userEmail ? `<tr><td class="label">Customer Email:</td><td class="value">${userEmail}</td></tr>` : ''}
              </table>
            </div>

            <p>No further automatic jobs will be dispatched for this recurring schedule series${afterStopDate && !isNewlyStoppedImmediately ? ` on or after ${afterStopDate}` : ''}.</p>
          </div>
          <div class="footer">
            <p>&copy; LocalMile.Plus &bull; MailPlus System Notification</p>
          </div>
        </div>
      </body>
      </html>
    `;

    await sendEmailNotification(subject, htmlContent, "scheduled_job_stopped");
  }

  // 3. Detect Schedule Frequency Added / Updated
  const normalizeFreqArray = (freq: any): string[] => {
    if (!Array.isArray(freq)) return [];
    const map: Record<string, string> = {
      'monday': 'Mon', 'tuesday': 'Tue', 'wednesday': 'Wed', 'thursday': 'Thu', 'friday': 'Fri', 'saturday': 'Sat', 'sunday': 'Sun',
      'mon': 'Mon', 'tue': 'Tue', 'wed': 'Wed', 'thu': 'Thu', 'fri': 'Fri', 'sat': 'Sat', 'sun': 'Sun',
      'm': 'Mon', 't': 'Tue', 'w': 'Wed', 'th': 'Thu', 'f': 'Fri'
    };
    const order = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const normalized = Array.from(new Set(freq.map((d: any) => map[String(d).toLowerCase()] || String(d))));
    return normalized.sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  };

  const beforeFreq = normalizeFreqArray(beforeData.frequency);
  const afterFreq = normalizeFreqArray(afterData.frequency);

  if (beforeFreq.join(",") !== afterFreq.join(",")) {
    const dayFullMap: Record<string, string> = {
      'Mon': 'Monday',
      'Tue': 'Tuesday',
      'Wed': 'Wednesday',
      'Thu': 'Thursday',
      'Fri': 'Friday',
      'Sat': 'Saturday',
      'Sun': 'Sunday'
    };
    const formatDays = (days: string[]) =>
      days.length > 0 ? days.map(d => dayFullMap[d] || d).join(", ") : "None";

    const addedDays = afterFreq.filter(d => !beforeFreq.includes(d));
    const removedDays = beforeFreq.filter(d => !afterFreq.includes(d));

    const subject = addedDays.length > 0 && removedDays.length === 0
      ? `NEW FREQUENCY ADDED: ${companyName} - ${displayService} (${formatDays(addedDays)})`
      : `SCHEDULE FREQUENCY UPDATED: ${companyName} - ${displayService}`;

    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #2d3748; background-color: #f4f7f8; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 15px rgba(0,0,0,0.05); }
          .header { background-color: #095c7b; padding: 25px; text-align: center; color: #ffffff; }
          .header h2 { margin: 0; font-size: 22px; font-weight: 700; }
          .content { padding: 30px; }
          .details-card { background-color: #f8fafb; border-left: 4px solid #095c7b; border-radius: 6px; padding: 18px 20px; margin: 20px 0; border-top: 1px solid #e2e8f0; border-right: 1px solid #e2e8f0; border-bottom: 1px solid #e2e8f0; }
          .details-table { width: 100%; border-collapse: collapse; }
          .details-table td { padding: 8px 0; font-size: 14px; }
          .details-table td.label { font-weight: 600; color: #4a5568; width: 40%; }
          .details-table td.value { color: #1a202c; font-weight: 500; }
          .footer { background-color: #f8fafb; padding: 15px; text-align: center; font-size: 12px; color: #718096; border-top: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h2>Schedule Frequency Updated</h2>
          </div>
          <div class="content">
            <p>Hello Franchisee & Dispatch Team,</p>
            <p>The recurring service frequency for <strong>${companyName}</strong> has been updated.</p>
            
            <div class="details-card">
              <table class="details-table">
                <tr>
                  <td class="label">Company Name:</td>
                  <td class="value"><strong>${companyName}</strong></td>
                </tr>
                <tr>
                  <td class="label">Service:</td>
                  <td class="value"><strong>${displayService}</strong></td>
                </tr>
                <tr>
                  <td class="label">New Scheduled Days:</td>
                  <td class="value"><strong style="color: #095c7b;">${formatDays(afterFreq)}</strong></td>
                </tr>
                <tr>
                  <td class="label">Previous Days:</td>
                  <td class="value">${formatDays(beforeFreq)}</td>
                </tr>
                ${addedDays.length > 0 ? `<tr><td class="label">Added Days:</td><td class="value"><strong style="color: #059669;">+ ${formatDays(addedDays)}</strong></td></tr>` : ''}
                ${removedDays.length > 0 ? `<tr><td class="label">Removed Days:</td><td class="value"><strong style="color: #dc2626;">- ${formatDays(removedDays)}</strong></td></tr>` : ''}
                ${pickupAddress ? `<tr><td class="label">Pickup Address:</td><td class="value">${pickupAddress}</td></tr>` : ''}
                ${deliveryAddress ? `<tr><td class="label">Delivery Address:</td><td class="value">${deliveryAddress}</td></tr>` : ''}
                ${userEmail ? `<tr><td class="label">Customer Email:</td><td class="value">${userEmail}</td></tr>` : ''}
              </table>
            </div>

            <p>Please log in to LocalMile.Plus portal to review the updated schedule.</p>
          </div>
          <div class="footer">
            <p>&copy; LocalMile.Plus &bull; MailPlus System Notification</p>
          </div>
        </div>
      </body>
      </html>
    `;

    await sendEmailNotification(subject, htmlContent, "scheduled_job_frequency_updated");
  }
});

// Logic: onJobStatusUpdated
export const onJobStatusUpdated = onDocumentUpdated({
  document: "jobs/{jobId}",
  database: "(default)",
  secrets: [prospectplusApiKey],
}, async (event) => {
  const afterData = event.data?.after.data();
  const beforeData = event.data?.before.data();

  if (!afterData || !beforeData) return;

  const statusAfter = afterData.status;
  const statusBefore = beforeData.status;
  
  if (statusAfter === statusBefore) return;

  const targetStatuses = ["completed", "in-progress", "in progress"];
  const isTargetStatus = targetStatuses.includes(statusAfter);

  if (isTargetStatus) {
    const uid = afterData.uid;
    const db = getDB();
    let leadId = extractStringId(afterData.customer_id);

    if (!leadId && uid) {
      try {
        const userDoc = await db.collection("users").doc(uid).get();
        if (userDoc.exists) {
          leadId = extractStringId(userDoc.data()?.customer_id);
        }
      } catch (err) {
        console.error("[onJobStatusUpdated] Error getting user customer_id:", err);
      }
    }

    if (!leadId) {
      console.warn(`[Lead Update] No leadId found for job ${event.params.jobId}. Skipping API calls.`);
      return;
    }

    // 1. Update Lead Bucket
    if (uid) {
      const userRef = db.collection("users").doc(uid);
      const userDoc = await userRef.get();

      if (userDoc.exists) {
        const userData = userDoc.data();
        if (userData?.role === "customer" && !userData?.leadBucketUpdated) {
          // Mark as updated so future jobs won't trigger this again for the same user
          await userRef.update({ leadBucketUpdated: true });

          console.log(`[Lead Update] 1st job for customer ${uid} reached ${statusAfter}. Calling ProspectPlus API for lead ${leadId}.`);

          try {
            const response = await fetch(`https://prospectplus.com.au/api/leads/${leadId}`, {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "x-api-key": prospectplusApiKey.value()
              },
              body: JSON.stringify({
                bucket: "account_manager"
              })
            });

            if (!response.ok) {
              console.error("[Lead Update] Failed to update lead bucket:", await response.text());
            } else {
              console.log(`[Lead Update] Successfully updated lead bucket for leadId ${leadId}`);
            }
          } catch (error) {
            console.error("[Lead Update] Error updating lead bucket:", error);
          }
        }
      }
    }

    // 2. Push job update to ProspectPlus API (for trial count decrement & status update)
    console.log(`[Trial Tracking] Job ${event.params.jobId} reached ${statusAfter} for leadId ${leadId}. Pushing to ProspectPlus API...`);
    try {
      const response = await fetch(`https://prospectplus.com.au/api/localmile/jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": prospectplusApiKey.value()
        },
        body: JSON.stringify({
          leadId,
          jobId: event.params.jobId,
          status: statusAfter,
          service: afterData.service || "Outgoing Mail Lodgement",
          completedAt: new Date().toISOString()
        })
      });

      if (!response.ok) {
        console.error("[Trial Tracking] Failed to push job update:", await response.text());
      } else {
        console.log(`[Trial Tracking] Successfully logged job update for leadId ${leadId}`);
      }
    } catch (error) {
      console.error("[Trial Tracking] Error pushing job update:", error);
    }
  }

});

// Logic: onCustomerActive
// Shared activation logic
async function activateRequestsForCustomer(newData: any, oldData: any) {
  if (newData.status === "Active" && oldData.status !== "Active") {
    const netsuiteId = newData.companyId || newData.netsuiteId;
    const companyName = newData.companyName;

    if (!netsuiteId && !companyName) {
      console.log("No ID or name found for customer activation.");
      return;
    }

    const firestore = getDB();
    const requestsRef = firestore.collection("requests");
    const docsToUpdate: admin.firestore.QueryDocumentSnapshot[] = [];

    // 1. Match by NetSuite ID
    if (netsuiteId) {
      const snap = await requestsRef
        .where("netsuiteCustomerId", "==", netsuiteId)
        .where("status", "==", "awaiting-activation")
        .get();
      snap.docs.forEach((d) => docsToUpdate.push(d as admin.firestore.QueryDocumentSnapshot));
    }

    // 2. Match by Company Name
    if (companyName) {
      const snap = await requestsRef
        .where("customer.company", "==", companyName)
        .where("status", "==", "awaiting-activation")
        .get();
      snap.docs.forEach((d) => {
        if (!docsToUpdate.find((existing) => existing.id === d.id)) {
          docsToUpdate.push(d as admin.firestore.QueryDocumentSnapshot);
        }
      });
    }

    // 3. Match by Email (Fallback)
    const email = newData.email || newData.companyEmail;
    if (email) {
      const snap = await requestsRef
        .where("customer.email", "==", email)
        .where("status", "==", "awaiting-activation")
        .get();
      snap.docs.forEach((d) => {
        if (!docsToUpdate.find((existing) => existing.id === d.id)) {
          docsToUpdate.push(d as admin.firestore.QueryDocumentSnapshot);
        }
      });
    }

    if (docsToUpdate.length === 0) {
      console.log(`No queued requests found for customer: ${companyName} (${netsuiteId})`);
      return;
    }

    console.log(`Activating ${docsToUpdate.length} requests for ${companyName}`);
    const batch = firestore.batch();
    docsToUpdate.forEach((doc) => {
      batch.update(doc.ref, {
        status: "pending",
        activatedAt: admin.firestore.FieldValue.serverTimestamp(),
        activationReason: "Customer became Active",
      });
    });

    await batch.commit();
    console.log("Batch activation complete.");
  }
}


/**
 * Helper to clean up (cancel) all scheduled jobs, pending requests, and future/today jobs
 * when a company's LocalMile access has been removed / cancelled / deactivated.
 */
export async function cleanupJobsAndSchedulesForCancelledCompany(
  db: admin.firestore.Firestore,
  companyId: string,
  reason: string = "Company LocalMile access removed"
) {
  if (!companyId) return;
  const companyIdStr = String(companyId).trim();
  if (!companyIdStr) return;

  console.log(`[cleanupJobsAndSchedulesForCancelledCompany] Starting cleanup for company: ${companyIdStr} (Reason: ${reason})`);

  const now = new Date();
  const sydneyFormatter = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = sydneyFormatter.formatToParts(now);
  let year = '', month = '', day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
  }
  const todayStr = `${year}-${month}-${day}`;

  const batch = db.batch();
  let ops = 0;

  try {
    // 1. Cancel active scheduled_jobs templates (by customer_id or parent_id)
    const schedQueries = [
      db.collection('scheduled_jobs').where('customer_id', '==', companyIdStr).where('status', 'in', ['accepted', 'scheduled', 'active']),
      db.collection('scheduled_jobs').where('parent_id', '==', companyIdStr).where('status', 'in', ['accepted', 'scheduled', 'active']),
    ];

    const schedProcessed = new Set<string>();
    for (const q of schedQueries) {
      const snap = await q.get();
      for (const doc of snap.docs) {
        if (!schedProcessed.has(doc.id)) {
          schedProcessed.add(doc.id);
          batch.update(doc.ref, {
            status: 'cancelled',
            recurrenceStatus: 'stopped',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            cancelledBy: 'system_access_revoked',
            cancellationReason: reason
          });
          ops++;
        }
      }
    }

    // 2. Cancel pending requests (by customer_id, netsuiteCustomerId, or parent_id)
    const reqQueries = [
      db.collection('requests').where('customer_id', '==', companyIdStr).where('status', 'in', ['pending', 'awaiting-activation']),
      db.collection('requests').where('netsuiteCustomerId', '==', companyIdStr).where('status', 'in', ['pending', 'awaiting-activation']),
      db.collection('requests').where('parent_id', '==', companyIdStr).where('status', 'in', ['pending', 'awaiting-activation']),
    ];

    const reqProcessed = new Set<string>();
    for (const q of reqQueries) {
      const snap = await q.get();
      for (const doc of snap.docs) {
        if (!reqProcessed.has(doc.id)) {
          reqProcessed.add(doc.id);
          batch.update(doc.ref, {
            status: 'cancelled',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            cancelledBy: 'system_access_revoked',
            cancellationReason: reason
          });
          ops++;
        }
      }
    }

    // 3. Cancel future or today's jobs (by customer_id or parent_id)
    const jobQueries = [
      db.collection('jobs').where('customer_id', '==', companyIdStr).where('status', 'in', ['scheduled', 'pending', 'accepted']),
      db.collection('jobs').where('parent_id', '==', companyIdStr).where('status', 'in', ['scheduled', 'pending', 'accepted']),
    ];

    const jobProcessed = new Set<string>();
    for (const q of jobQueries) {
      const snap = await q.get();
      for (const doc of snap.docs) {
        const jData = doc.data();
        // Only cancel if date is today or in the future
        if (jData.date >= todayStr && !jobProcessed.has(doc.id)) {
          jobProcessed.add(doc.id);
          batch.update(doc.ref, {
            status: 'cancelled',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            cancelledBy: 'system_access_revoked',
            cancelReason: reason
          });
          ops++;
        }
      }
    }

    if (ops > 0) {
      await batch.commit();
      console.log(`[cleanupJobsAndSchedulesForCancelledCompany] Successfully cancelled ${schedProcessed.size} scheduled templates, ${reqProcessed.size} requests, and ${jobProcessed.size} jobs for company ${companyIdStr}`);
    } else {
      console.log(`[cleanupJobsAndSchedulesForCancelledCompany] No active jobs, requests, or schedules found to cancel for company ${companyIdStr}`);
    }
  } catch (err) {
    console.error(`[cleanupJobsAndSchedulesForCancelledCompany] Error cleaning up company ${companyIdStr}:`, err);
  }
}

/**
 * Check if a company has had its LocalMile access removed / cancelled / deactivated.
 */
export async function isCompanyLocalMileAccessRevoked(
  db: admin.firestore.Firestore,
  companyId: string
): Promise<{ isRevoked: boolean; reason?: string }> {
  if (!companyId || companyId === 'test_standalone_customer') {
    return { isRevoked: false };
  }

  try {
    const compDoc = await db.collection('companies').doc(String(companyId)).get();
    if (compDoc.exists) {
      const compData = compDoc.data();
      const status = (compData?.status || compData?.customerStatus || '').toString().toLowerCase().trim();

      // Check if the company was reactivated after any deactivation
      const reactivatedTime = compData?.reactivatedAt ? new Date(compData.reactivatedAt).getTime() : 0;
      const deactivatedTime = compData?.deactivatedAt ? new Date(compData.deactivatedAt).getTime() : 0;
      const isReactivated = reactivatedTime > 0 && reactivatedTime >= deactivatedTime;

      const isExplicitRevokedStatus =
        status === 'cancelled' ||
        status === 'deactivated' ||
        status === 'inactive' ||
        status === 'disabled' ||
        status === 'lost';

      if (isExplicitRevokedStatus) {
        return { isRevoked: true, reason: `Company status is '${status}'` };
      }

      if (compData?.cancelled === true) {
        return { isRevoked: true, reason: `Company is marked cancelled` };
      }

      // If deactivatedAt exists without being superseded by reactivatedAt
      if (compData?.deactivatedAt != null && !isReactivated) {
        return { isRevoked: true, reason: `Company status is '${status || 'deactivated'}'` };
      }
    }
  } catch (err) {
    console.error(`[isCompanyLocalMileAccessRevoked] Error checking company ${companyId}:`, err);
  }

  return { isRevoked: false };
}

// Logic: onCustomerActive (LPO Subcollection)
export const onCustomerActive = onDocumentUpdated({
  document: "companies/{parentId}/customers/{customerId}",
  database: "(default)",
}, async (event) => {
  const newData = event.data?.after.data();
  const oldData = event.data?.before.data();
  if (!newData || !oldData) return;
  await activateRequestsForCustomer(newData, oldData);
});

// Logic: onIndependentCustomerActive (Top-level Collection)
export const onIndependentCustomerActive = onDocumentUpdated({
  document: "customers/{customerId}",
  database: "(default)",
}, async (event) => {
  const newData = event.data?.after.data();
  const oldData = event.data?.before.data();
  if (!newData || !oldData) return;
  await activateRequestsForCustomer(newData, oldData);
});

async function handleCustomerCancellation(newData: any, oldData: any, customerId: string, parentId?: string, gmailAppPassword?: any) {
  if (newData.status === "cancelled" && oldData.status !== "cancelled") {
    console.log(`[Customer Cancellation] Triggered for ${newData.companyName} (${customerId})`);

    const db = getDB();

    // Clean up all scheduled jobs, pending requests, and future jobs for this cancelled customer
    await cleanupJobsAndSchedulesForCancelledCompany(db, customerId, newData.cancellationReason || "Customer status marked cancelled");

    // Get Parent Name
    let parentName = "Independent Customer";
    if (parentId) {
      try {
        const parentDoc = await db.collection("companies").doc(parentId).get();
        if (parentDoc.exists) {
          parentName = parentDoc.data()?.name || parentName;
        }
      } catch (e) {
        console.error("Error fetching parent name:", e);
      }
    }

    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: "bookings@localmile.plus",
        pass: gmailAppPassword.value(),
      },
    });

    const customerName = newData.companyName || newData.company_name || "Unknown Customer";
    const netsuiteId = newData.companyId || newData.customerInternalId || newData.netsuiteId || "N/A";
    const reason = newData.cancellationReason || "No reason provided";
    const notes = newData.cancellationNotes || "No notes provided";

    const mailOptions = {
      from: '"LocalMile.Plus Notifications" <localmile@mailplus.com.au>',
      to: "mailplusit@mailplus.com.au",
      subject: `CUSTOMER CANCELLED: ${customerName} (${parentName})`,
      html: `
        <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
          <h2 style="color: #dc2626;">Customer Cancellation Notification</h2>
          <p>The following customer has been cancelled in the LocalMile.Plus system.</p>
          
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
                <td style="padding: 8px 0; color: #666; width: 150px;"><strong>Customer:</strong></td>
                <td>${customerName}</td>
            </tr>
            <tr>
                <td style="padding: 8px 0; color: #666;"><strong>NetSuite ID:</strong></td>
                <td>${netsuiteId}</td>
            </tr>
            <tr>
                <td style="padding: 8px 0; color: #666;"><strong>${parentId ? 'Parent Account' : 'Hierarchy'}:</strong></td>
                <td>${parentName}</td>
            </tr>
            ${parentId ? `
            <tr>
                <td style="padding: 8px 0; color: #666;"><strong>Parent ID:</strong></td>
                <td>${parentId}</td>
            </tr>` : ''}
          </table>
          
          <div style="margin-top: 20px; padding: 15px; background: #fef2f2; border-radius: 8px;">
            <p><strong>Reason:</strong> ${reason}</p>
            <p><strong>Notes:</strong> ${notes}</p>
          </div>

          <p style="font-size: 12px; color: #999; margin-top: 30px;">
            This is an automated notification from LocalMile.Plus
          </p>
        </div>
      `,
    };

    try {
      await transporter.sendMail(mailOptions);
      console.log(`[Email Success] Cancellation email sent for ${customerName}`);

      // Log to communications
      await logCommunication({
        from: "bookings@localmile.plus",
        to: "mailplusit@mailplus.com.au",
        subject: mailOptions.subject,
        body: mailOptions.html,
        type: 'sent',
        metadata: {
          parentId,
          customerId,
          companyName: customerName,
          type: 'cancellation_notification'
        }
      });
    } catch (error) {
      console.error(`[Email Error] Failed to send cancellation email:`, error);
    }
  }
}

// Logic: onCustomerCancelled (LPO Subcollection)
export const onCustomerCancelled = onDocumentUpdated({
  document: "companies/{parentId}/customers/{customerId}",
  database: "(default)",
  secrets: [gmailAppPassword],
}, async (event) => {
  const newData = event.data?.after.data();
  const oldData = event.data?.before.data();
  const { parentId, customerId } = event.params;
  if (!newData || !oldData) return;
  await handleCustomerCancellation(newData, oldData, customerId, parentId, gmailAppPassword);
});

// Logic: onIndependentCustomerCancelled (Top-level Collection)
export const onIndependentCustomerCancelled = onDocumentUpdated({
  document: "customers/{customerId}",
  database: "(default)",
  secrets: [gmailAppPassword],
}, async (event) => {
  const newData = event.data?.after.data();
  const oldData = event.data?.before.data();
  const { customerId } = event.params;
  if (!newData || !oldData) return;
  await handleCustomerCancellation(newData, oldData, customerId, undefined, gmailAppPassword);
});

// Logic: onCompanyUpdated (Monitor company status change to cancelled/deactivated/inactive)
export const onCompanyUpdated = onDocumentUpdated({
  document: "companies/{companyId}",
  database: "(default)",
}, async (event) => {
  const newData = event.data?.after.data();
  const oldData = event.data?.before.data();
  const { companyId } = event.params;
  if (!newData || !oldData) return;

  const newStatus = (newData.status || newData.customerStatus || "").toString().toLowerCase().trim();
  const oldStatus = (oldData.status || oldData.customerStatus || "").toString().toLowerCase().trim();

  const isExplicitRevoked = (s: string) => s === "cancelled" || s === "deactivated" || s === "inactive" || s === "lost";

  const newReactivatedTime = newData.reactivatedAt ? new Date(newData.reactivatedAt).getTime() : 0;
  const newDeactivatedTime = newData.deactivatedAt ? new Date(newData.deactivatedAt).getTime() : 0;
  const isReactivatedNow = newReactivatedTime > 0 && newReactivatedTime >= newDeactivatedTime;

  const isCancelledNow = (isExplicitRevoked(newStatus) || newData.cancelled === true || (newData.deactivatedAt != null && !isReactivatedNow)) && !isReactivatedNow;
  const wasCancelledBefore = isExplicitRevoked(oldStatus) || oldData.cancelled === true || oldData.deactivatedAt != null;

  if (isCancelledNow && !wasCancelledBefore) {
    console.log(`[onCompanyUpdated] Company ${companyId} status changed from '${oldStatus}' to '${newStatus}'. Cleaning up jobs and schedules...`);
    const db = getDB();
    await cleanupJobsAndSchedulesForCancelledCompany(db, companyId, `Company status updated to '${newStatus || 'cancelled'}'`);
  }
});

// Logic: sendEmailFromNetSuite (NetSuite API)
export const sendEmailFromNetSuite = onRequest({
  secrets: [gmailAppPassword, netsuiteApiKey],
  cors: true, // Allow cross-origin requests from NetSuite
}, async (req, res) => {
  // 1. Security Check
  const providedKey = req.headers['x-api-key'] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call NetSuite Email API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  // 2. Parse and Validate Body
  const { to, cc, subject, html, metadata } = req.body;

  if (!to || !subject || !html) {
    res.status(400).send({ success: false, message: "Missing required fields: to, subject, or html." });
    return;
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "bookings@localmile.plus",
      pass: gmailAppPassword.value(),
    },
  });

  const taggedHtml = injectMetadataTag(html, metadata);

  const mailOptions = {
    from: '"LocalMile.Plus" <localmile@mailplus.com.au>',
    to: Array.isArray(to) ? to.join(',') : to,
    cc: cc ? (Array.isArray(cc) ? cc.join(',') : cc) : undefined,
    subject: metadata?.jobId ? `[Ref: ${metadata.jobId}] ${subject}` : subject,
    html: taggedHtml,
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log("NetSuite Email sent:", info.messageId);

    // Log to communications
    await logCommunication({
      from: "bookings@localmile.plus",
      to: mailOptions.to,
      subject: mailOptions.subject,
      body: taggedHtml,
      type: 'sent',
      metadata: metadata || {}
    });

    res.status(200).send({ success: true, messageId: info.messageId });
  } catch (error: any) {
    console.error("Error sending NetSuite email:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

// Logic: callNetSuite
export const callNetSuiteProxy = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { url } = request.data;
  if (!url) {
    throw new HttpsError("invalid-argument", "The function must be called with a 'url' argument.");
  }

  console.log(`Calling NetSuite URL: ${url}`);
  try {
    const response = await fetch(url);
    const text = await response.text();
    try {
      const result = JSON.parse(text.trim());
      return result;
    } catch (e) {
      console.warn("NetSuite Proxy JSON parse warning:", e, "Raw text:", text);
      // If it's not valid JSON but it's not an HTTP error, we can return the text directly
      return { _rawText: text };
    }
  } catch (error) {
    console.error("NetSuite Proxy Error:", error);
    throw new HttpsError("internal", "Failed to communicate with NetSuite API.");
  }
});

// Logic: syncProspectPlusTermsAccepted
export const syncProspectPlusTermsAccepted = onCall({ invoker: "public", secrets: [prospectplusApiKey] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { customer_id, role } = request.data;
  if (!customer_id) {
    throw new HttpsError("invalid-argument", "The function must be called with a 'customer_id' argument.");
  }

  const leadId = extractStringId(customer_id);
  if (!leadId) {
    throw new HttpsError("invalid-argument", "Invalid customer_id format.");
  }

  console.log(`[ProspectPlus Sync] Processing LocalMile T&C acceptance for leadId: ${leadId} (role: ${role || "customer"})`);

  try {
    let isSigned = false;

    // 1. Record T&C acceptance in ProspectPlus first (unless parent LPO role) and check if already signed
    if (role !== "parent") {
      const acceptRes = await fetch("https://prospectplus.com.au/api/localmile/accept-tnc", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": prospectplusApiKey.value()
        },
        body: JSON.stringify({ customer_id: leadId })
      });

      if (acceptRes.ok) {
        const acceptData = await acceptRes.json() as any;
        isSigned = Boolean(acceptData?.isSigned);
        console.log(`[ProspectPlus Sync] accept-tnc succeeded for ${leadId}. isSigned=${isSigned}`);
      } else if (acceptRes.status === 404) {
        // Fallback to legacy PATCH /api/leads/[id] if accept-tnc endpoint is not yet deployed
        const fallbackPayload = {
          localMileTermsAccepted: true,
          localMileTermsAcceptedAt: new Date().toISOString(),
          customerStatus: "LocalMile Pending"
        };
        const fallbackRes = await fetch(`https://prospectplus.com.au/api/leads/${leadId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": prospectplusApiKey.value()
          },
          body: JSON.stringify(fallbackPayload)
        });
        if (!fallbackRes.ok) {
          const errorText = await fallbackRes.text();
          console.error("[ProspectPlus Sync] Fallback T&C sync failed:", errorText);
          throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
        }
      } else {
        const errorText = await acceptRes.text();
        console.error("[ProspectPlus Sync] Failed to sync T&C acceptance:", errorText);
        throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
      }
    }

    // 2. Only call NetSuite Scriptlet 2651 if the customer is NOT already signed in ProspectPlus
    if (isSigned) {
      console.log(`[ProspectPlus Sync] Customer ${leadId} is already signed in ProspectPlus. Skipping NetSuite Scriptlet 2651.`);
      return { success: true, skippedNetSuite: true, isSigned: true };
    }

    const NETSUITE_API = "https://1048144.extforms.netsuite.com/app/site/hosting/scriptlet.nl?script=2651&deploy=1&compid=1048144&ns-at=AAEJ7tMQw7tByDrNz9mBKJClYrkviPQk8RDvPIPPvfM4H6eU7vo";
    const nsUrl = `${NETSUITE_API}&customer_id=${encodeURIComponent(leadId)}`;
    const nsRes = await fetch(nsUrl, { method: "GET" });
    const nsText = await nsRes.text();
    let nsData: any = {};
    try {
      nsData = JSON.parse(nsText.trim());
    } catch {
      nsData = { _rawText: nsText };
    }

    const successStatus = nsData.success === true || nsData.success === "true" || nsData.success === 1;
    const messageStr = typeof nsData.message === "string" ? nsData.message.toLowerCase() : "";
    const hasSuccessMessage = messageStr.includes("status updated successfully") || messageStr.includes("success");

    if (!nsRes.ok || (!successStatus && !hasSuccessMessage)) {
      console.error("[NetSuite T&C Sync] Failed:", nsText);
      throw new HttpsError("internal", nsData.message || "Failed to update status in NetSuite");
    }

    console.log(`[ProspectPlus Sync] Successfully synced T&C acceptance with NetSuite & ProspectPlus for leadId: ${leadId}`);
    return { success: true, skippedNetSuite: false, isSigned: false };
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    console.error("[ProspectPlus Sync] Error syncing T&C acceptance:", error);
    throw new HttpsError("internal", error?.message || "Failed to sync with ProspectPlus API.");
  }
});

// Logic: syncProspectPlusTrialCredits
export const syncProspectPlusTrialCredits = onCall({ invoker: "public", secrets: [prospectplusApiKey] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { customer_id, trial_credits_balance } = request.data;
  if (!customer_id) {
    throw new HttpsError("invalid-argument", "The function must be called with a 'customer_id' argument.");
  }
  if (typeof trial_credits_balance !== 'number') {
    throw new HttpsError("invalid-argument", "The function must be called with a 'trial_credits_balance' numeric argument.");
  }

  const leadId = extractStringId(customer_id);
  if (!leadId) {
    throw new HttpsError("invalid-argument", "Invalid customer_id format.");
  }

  console.log(`[ProspectPlus Sync] Syncing trial credits for leadId: ${leadId}, balance: ${trial_credits_balance}`);

  try {
    const payload = {
      localMileTrialsRemaining: trial_credits_balance
    };

    const response = await fetch(`https://prospectplus.com.au/api/leads/${leadId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": prospectplusApiKey.value()
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("[ProspectPlus Sync] Failed to sync trial credits:", errorText);
      throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
    }

    console.log(`[ProspectPlus Sync] Successfully synced trial credits for leadId: ${leadId}`);
    return { success: true };
  } catch (error) {
    console.error("[ProspectPlus Sync] Error syncing trial credits:", error);
    throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
  }
});

// Logic: syncProspectPlusABN
export const syncProspectPlusABN = onCall({ invoker: "public", secrets: [prospectplusApiKey] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { customer_id, abn } = request.data;
  if (!customer_id) {
    throw new HttpsError("invalid-argument", "The function must be called with a 'customer_id' argument.");
  }
  if (!abn) {
    throw new HttpsError("invalid-argument", "The function must be called with an 'abn' argument.");
  }

  const leadId = extractStringId(customer_id);
  if (!leadId) {
    throw new HttpsError("invalid-argument", "Invalid customer_id format.");
  }

  console.log(`[ProspectPlus Sync] Syncing ABN for leadId: ${leadId}, abn: ${abn}`);

  try {
    const payload = {
      abn: abn
    };

    const response = await fetch(`https://prospectplus.com.au/api/leads/${leadId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": prospectplusApiKey.value()
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("[ProspectPlus Sync] Failed to sync ABN:", errorText);
      throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
    }

    console.log(`[ProspectPlus Sync] Successfully synced ABN for leadId: ${leadId}`);
    return { success: true };
  } catch (error) {
    console.error("[ProspectPlus Sync] Error syncing ABN:", error);
    throw new HttpsError("internal", "Failed to sync with ProspectPlus API.");
  }
});


// Logic: onChatMessageSent
export const onChatMessageSent = onDocumentUpdated({
  document: "requests/{requestId}",
  database: "(default)",
}, async (event) => {
  const afterData = event.data?.after.data();
  const beforeData = event.data?.before.data();

  if (!afterData || !beforeData) return;

  const afterChat = afterData.chat || [];
  const beforeChat = beforeData.chat || [];

  if (afterChat.length > beforeChat.length) {
    const lastMessage = afterChat[afterChat.length - 1];
    const sender = lastMessage.sender;
    const text = lastMessage.text;
    const requestId = event.params.requestId;
    const refId = requestId.slice(0, 8).toUpperCase();
    const clickAction = `https://localmile.plus/request/${requestId}`;

    const messaging = admin.messaging();
    const db = getDB();

    if (sender === 'user') {
      const parentId = afterData.parent_id;
      if (!parentId) return;

      const usersSnapshot = await db.collection('users')
        .where('parent_id', '==', parentId)
        .get();

      const tokens: string[] = [];
      usersSnapshot.forEach(doc => {
        const userData = doc.data();
        if (userData.fcmTokens && Array.isArray(userData.fcmTokens)) {
          tokens.push(...userData.fcmTokens);
        }
      });

      const uniqueTokens = [...new Set(tokens)].filter(t => !!t);
      console.log(`[Notification] Found ${uniqueTokens.length} unique operator tokens for Parent: ${parentId}`);

      if (uniqueTokens.length > 0) {
        const payload: admin.messaging.MulticastMessage = {
          notification: {
            title: `[Ref: #${refId}] New message from ${afterData.customer.company}`,
            body: text,
          },
          data: {
            title: `[Ref: #${refId}] New message from ${afterData.customer.company}`,
            body: text,
            link: clickAction
          },
          webpush: {
            fcmOptions: {
              link: clickAction
            }
          },
          tokens: uniqueTokens
        };

        const response = await messaging.sendEachForMulticast(payload);
        console.log(`Successfully sent ${response.successCount} operator notifications.`);

        if (response.failureCount > 0) {
          console.error(`Failed to send ${response.failureCount} operator notifications.`);
          response.responses.forEach((resp, idx) => {
            if (!resp.success) {
              console.error(`Token Index ${idx} Error:`, resp.error);
            }
          });
        }
      }
    } else if (sender === 'parent' || sender === 'operator') {
      const tokens = (afterData.customerTokens || []) as string[];
      const uniqueTokens = [...new Set(tokens)].filter(t => !!t);
      console.log(`[Notification] Found ${uniqueTokens.length} customer tokens for Request: ${requestId}`);

      if (uniqueTokens.length > 0) {
        const payload: admin.messaging.MulticastMessage = {
          notification: {
            title: `[Ref: #${refId}] Message from Parent`,
            body: text,
          },
          data: {
            title: `[Ref: #${refId}] Message from Parent`,
            body: text,
            link: clickAction
          },
          webpush: {
            fcmOptions: {
              link: clickAction
            }
          },
          tokens: uniqueTokens
        };

        const response = await messaging.sendEachForMulticast(payload);
        console.log(`Successfully sent ${response.successCount} customer notifications.`);

        if (response.failureCount > 0) {
          console.error(`Failed to send ${response.failureCount} customer notifications.`);
          response.responses.forEach((resp, idx) => {
            if (!resp.success) {
              console.error(`Token Index ${idx} Error:`, resp.error);
            }
          });
        }
      }
    }
  }
});

// Logic: updateJobStatus
export const updateJobStatus = onRequest({
  cors: true,
}, async (req, res) => {
  // Validate method
  if (req.method !== 'POST') {
    res.status(405).send({ success: false, message: "Method Not Allowed" });
    return;
  }

  // Validate Authorization header
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).send({ success: false, message: "Unauthorized. Missing or invalid Authorization header." });
    return;
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    await admin.auth().verifyIdToken(token);
  } catch (error: any) {
    console.error("Token verification failed:", error);
    res.status(401).send({ success: false, message: "Unauthorized. Invalid token." });
    return;
  }

  // Support both wrapped "data" field (Firebase Callable standard) and direct body
  const payload = req.body.data || req.body;
  const { jobId, collectionName, status, stops } = payload;

  if (!jobId || !collectionName) {
    res.status(400).send({ success: false, message: "jobId and collectionName are required." });
    return;
  }

  if (!['jobs', 'requests'].includes(collectionName)) {
    res.status(400).send({ success: false, message: "collectionName must be either 'jobs' or 'requests'." });
    return;
  }

  const db = getDB();
  const docRef = db.collection(collectionName).doc(jobId);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    res.status(404).send({ success: false, message: "Job not found." });
    return;
  }

  const jobData = docSnap.data();
  if (!jobData) {
    res.status(500).send({ success: false, message: "Job data is empty." });
    return;
  }

  const updatedData: any = {
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };

  let currentStops = [...(jobData.stops || [])];
  let stopsUpdated = false;

  if (stops && Array.isArray(stops)) {
    stops.forEach((stopUpdate: { index: number, status: string }) => {
      const { index, status: stopStatus } = stopUpdate;
      if (currentStops[index]) {
        currentStops[index] = { ...currentStops[index], status: stopStatus };
        stopsUpdated = true;
      }
    });
    updatedData.stops = currentStops;
  }

  if (status) {
    updatedData.status = status;
  } else if (stopsUpdated) {
    const allCompleted = currentStops.every((s: any) => s.status === 'completed');
    const anyCompleted = currentStops.some((s: any) => s.status === 'completed');

    if (allCompleted) {
      updatedData.status = 'completed';
    } else if (anyCompleted) {
      updatedData.status = 'in-progress';
    }
  }

  await docRef.update(updatedData);

  res.status(200).send({
    success: true,
    jobId,
    status: updatedData.status || jobData.status,
    stopsUpdated
  });
});

// Helpers for checking customer overdue invoices (> 7 days old & unpaid)
function parseInvoiceDate(dateVal: any): Date | null {
  if (!dateVal) return null;
  if (typeof dateVal.toDate === 'function') {
    return dateVal.toDate();
  }
  if (typeof dateVal === 'number') {
    return new Date(dateVal);
  }
  if (typeof dateVal === 'string') {
    const match = dateVal.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      return new Date(parseInt(match[1]), parseInt(match[2]) - 1, parseInt(match[3]));
    }
    const d = new Date(dateVal);
    if (!isNaN(d.getTime())) {
      return d;
    }
  }
  return null;
}

const prospectCompanyExistenceCache = new Map<string, boolean>();

async function checkCompanyOverdueInvoices(
  db: admin.firestore.Firestore,
  companyId: string,
  hasKnownScheduledJob: boolean = false
): Promise<{ isOverdue: boolean; invoiceNum?: string }> {
  if (!companyId || companyId === 'test_standalone_customer') {
    return { isOverdue: false };
  }
  try {
    // 1. Check if company has at least one active/scheduled job template in LocalMile
    let hasScheduledJob = hasKnownScheduledJob;
    if (!hasScheduledJob) {
      const schedJobsSnap = await db.collection('scheduled_jobs')
        .where('customer_id', '==', String(companyId))
        .where('status', 'in', ['accepted', 'scheduled', 'active'])
        .limit(1)
        .get();

      hasScheduledJob = !schedJobsSnap.empty;
      if (!hasScheduledJob) {
        const schedJobsParentSnap = await db.collection('scheduled_jobs')
          .where('parent_id', '==', String(companyId))
          .where('status', 'in', ['accepted', 'scheduled', 'active'])
          .limit(1)
          .get();
        hasScheduledJob = !schedJobsParentSnap.empty;
      }
    }

    // 2. If it has a scheduled job, check if this company exists in ProspectPlus DB under 'companies' collection
    if (hasScheduledJob) {
      let existsInProspect = prospectCompanyExistenceCache.get(String(companyId));
      if (existsInProspect === undefined) {
        let prospectDb: admin.firestore.Firestore;
        try {
          prospectDb = admin.app("prospectplus").firestore();
        } catch {
          prospectDb = admin.initializeApp({
            projectId: "mailplus-outbound-leads-crm"
          }, "prospectplus").firestore();
        }

        const prospectCompanyDoc = await prospectDb.collection("companies").doc(String(companyId)).get();
        existsInProspect = prospectCompanyDoc.exists;
        prospectCompanyExistenceCache.set(String(companyId), existsInProspect);
      }

      if (existsInProspect) {
        console.log(`[checkCompanyOverdueInvoices] Company ${companyId} has scheduled jobs and exists in ProspectPlus companies collection. Bypassing overdue invoice policy.`);
        return { isOverdue: false };
      }
    }

    const invoicesSnap = await db.collection(`companies/${companyId}/invoices`).get();
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    for (const docSnap of invoicesSnap.docs) {
      const data = docSnap.data();
      const status = (data.status || '').toString().toLowerCase().trim();
      const isPaid = status === 'paid in full' || status === 'paid';
      const isVoidOrCancelled = status === 'voided' || status === 'void' || status === 'cancelled' || status === 'canceled';
      const totalAmount = typeof data.totalAmount === 'number' ? data.totalAmount : parseFloat(data.totalAmount || '0');

      if (!isPaid && !isVoidOrCancelled && totalAmount > 0) {
        const invoiceDate = parseInvoiceDate(data.date);
        if (invoiceDate && invoiceDate < sevenDaysAgo) {
          return { isOverdue: true, invoiceNum: data.invoiceNum || docSnap.id };
        }
      }
    }
  } catch (err) {
    console.error(`[checkCompanyOverdueInvoices] Error checking invoices for company ${companyId}:`, err);
  }
  return { isOverdue: false };
}

// Logic: generateDailyScheduledJobs
export const generateDailyScheduledJobs = onSchedule({
  schedule: "5 5 * * *", // 5:05 AM every day
  timeZone: "Australia/Sydney", // Adjust to LPO timezone
  timeoutSeconds: 540,
  memory: "512MiB",
}, async (event) => {
  const db = getDB();

  // Use Australia/Sydney timezone for date calculations
  const sydneyTimeFormatter = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short'
  });

  // parts will look like: [ { type: 'weekday', value: 'Wed' }, ... ]
  const parts = sydneyTimeFormatter.formatToParts(new Date());

  // Log parts as a string to see the internal structure in logs
  console.log("Time parts:", JSON.stringify(parts));

  let year = '';
  let month = '';
  let day = '';
  let todayDayName = '';

  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
    if (part.type === 'weekday') todayDayName = part.value;
  }

  // Sometimes 'short' weekday returns "Wed." or "Wed", we just need the first 3 chars
  todayDayName = todayDayName.substring(0, 3);

  const todayStr = `${year}-${month}-${day}`;

  // Log the final calculated date and day name
  console.log(`Target Date: ${todayStr}, Day Name: ${todayDayName}`);

  const scheduledJobsRef = db.collection('scheduled_jobs');
  const jobsRef = db.collection('jobs');

  const snapshot = await scheduledJobsRef.where('status', 'in', ['accepted', 'scheduled']).get();
  let generatedCount = 0;

  let batch = db.batch();
  let operationsInBatch = 0;
  const overdueInvoiceCache = new Map<string, { isOverdue: boolean; invoiceNum?: string }>();
  const companyAccessCache = new Map<string, { isRevoked: boolean; reason?: string }>();

  for (const doc of snapshot.docs) {
    const template = doc.data();

    // Check if job is stopped or skipped today
    if (template.recurrenceStatus === 'stopped') continue;
    if (template.stopDate && todayStr >= template.stopDate) {
      batch.update(doc.ref, {
        recurrenceStatus: 'stopped',
        stoppedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      operationsInBatch++;
      if (operationsInBatch >= 450) {
        await batch.commit();
        batch = db.batch();
        operationsInBatch = 0;
      }
      continue;
    }
    if (template.skippedDates && template.skippedDates.includes(todayStr)) continue;

    // Check if the template has started
    if (template.date > todayStr) continue;

    // Check if today matches the frequency
    if (template.frequency && Array.isArray(template.frequency) && template.frequency.includes(todayDayName)) {

      // Check if access to LocalMile for this company has been revoked/cancelled
      const companyIdForAccessCheck = template.customer_id || template.customer?.netsuiteId || template.customer?.id || template.parent_id;
      if (companyIdForAccessCheck && companyIdForAccessCheck !== 'test_standalone_customer') {
        let accessStatus = companyAccessCache.get(companyIdForAccessCheck);
        if (!accessStatus) {
          accessStatus = await isCompanyLocalMileAccessRevoked(db, companyIdForAccessCheck);
          companyAccessCache.set(companyIdForAccessCheck, accessStatus);
        }
        if (accessStatus.isRevoked) {
          console.log(`[generateDailyScheduledJobs] Skipping and cleaning up scheduled job template ${doc.id} for company ${companyIdForAccessCheck}: ${accessStatus.reason}`);
          await cleanupJobsAndSchedulesForCancelledCompany(db, companyIdForAccessCheck, accessStatus.reason);
          continue;
        }
      }

      // Avoid duplicate generation for this exact template + date
      const existingInstances = await jobsRef
        .where('scheduledJobId', '==', doc.id)
        .where('date', '==', todayStr)
        .get();

      if (existingInstances.empty) {
        // Check for unpaid overdue invoice (>7 days old) for this company
        const companyIdForInvoiceCheck = template.customer_id || template.customer?.netsuiteId || template.customer?.id || template.parent_id;
        if (companyIdForInvoiceCheck && companyIdForInvoiceCheck !== 'test_standalone_customer') {
          let overdueStatus = overdueInvoiceCache.get(companyIdForInvoiceCheck);
          if (!overdueStatus) {
            overdueStatus = await checkCompanyOverdueInvoices(db, companyIdForInvoiceCheck, true);
            overdueInvoiceCache.set(companyIdForInvoiceCheck, overdueStatus);
          }
          if (overdueStatus.isOverdue && !template.unpaidInvoiceOverride && !template.hasOverdueInvoiceOverride) {
            console.log(`[generateDailyScheduledJobs] Skipping scheduled job template ${doc.id} for company ${companyIdForInvoiceCheck} due to unpaid overdue invoice #${overdueStatus.invoiceNum || 'N/A'}`);
            continue;
          }
        }

        let instanceIsFree = template.is_free_job;
        const customerId = template.customer_id;

        // Check if creator role is customer
        let isCustomerRole = template.userRole === 'customer';
        if (!isCustomerRole && template.uid) {
          try {
            const userSnap = await db.collection('users').doc(template.uid).get();
            if (userSnap.exists && userSnap.data()?.role === 'customer') {
              isCustomerRole = true;
            }
          } catch (err) {
            console.error(`Error checking user ${template.uid} role:`, err);
          }
        }

        if (isCustomerRole && customerId) {
          try {
            const compDoc = await db.collection('companies').doc(customerId).get();
            if (compDoc.exists) {
              const compData = compDoc.data();
              const trialBalance = typeof compData?.trial_credits_balance === 'number' ? compData.trial_credits_balance : 0;

              if (trialBalance > 0 && (template.is_free_job === true || template.is_free_job === 'true')) {
                instanceIsFree = true;
                // Decrement trial balance by 1 for customer free job generation
                await db.collection('companies').doc(customerId).update({
                  trial_credits_balance: admin.firestore.FieldValue.increment(-1)
                });
              } else {
                instanceIsFree = false;
                // If template was marked free previously, update template doc to false
                if (template.is_free_job === true || template.is_free_job === 'true') {
                  const tUpdate: any = { is_free_job: false };
                  if (compData?.servicePMPOInternalID) {
                    if (template.serviceInternalId === compData.serviceTrialInternalID || !template.serviceInternalId) {
                      tUpdate.serviceInternalId = compData.servicePMPOInternalID;
                    }
                    if (template.servicePMPOInternalID === compData.serviceTrialInternalID) {
                      tUpdate.servicePMPOInternalID = compData.servicePMPOInternalID;
                    }
                    if (compData.servicePMPORate) {
                      tUpdate.serviceRate = compData.servicePMPORate;
                    }
                  }
                  await scheduledJobsRef.doc(doc.id).update(tUpdate);
                  Object.assign(template, tUpdate);
                }
              }
            }
          } catch (err) {
            console.error(`Error processing customer trial credits for scheduled job ${doc.id}:`, err);
          }
        }

        // Determine effective serviceInternalId and serviceRate from template or company
        let instanceServiceInternalId = template.serviceInternalId || null;
        let instanceServiceRate = template.serviceRate || null;

        if ((!instanceServiceInternalId || !instanceServiceRate) && customerId) {
          try {
            const compDoc = await db.collection('companies').doc(customerId).get();
            if (compDoc.exists) {
              const compData = compDoc.data();
              const normSvc = (template.service || '').toLowerCase();
              if (normSvc.includes('site-to-lpo') || normSvc.includes('site-to-australia post') || normSvc.includes('pmpo')) {
                if (!instanceServiceInternalId) {
                  instanceServiceInternalId = (instanceIsFree && compData?.serviceTrialInternalID)
                    ? compData.serviceTrialInternalID
                    : (compData?.servicePMPOInternalID || compData?.lpoServicePMPOInternalID || null);
                }
                if (!instanceServiceRate) {
                  instanceServiceRate = compData?.servicePMPORate || compData?.lpoServicePMPORate || '15';
                }
              } else if (normSvc.includes('lpo-to-site') || normSvc.includes('australia post-to-site') || normSvc.includes('ampo')) {
                if (!instanceServiceInternalId) {
                  instanceServiceInternalId = compData?.serviceAMPOInternalID || compData?.lpoServiceAMPOInternalID || null;
                }
                if (!instanceServiceRate) {
                  instanceServiceRate = compData?.serviceAMPORate || compData?.lpoServiceAMPORate || '15';
                }
              }
            }
          } catch (err) {
            console.error(`Error resolving service metadata for company ${customerId}:`, err);
          }
        }

        // Create new instance
        const newJobRef = jobsRef.doc();
        batch.set(newJobRef, {
          ...template, // Copies all fields including stops
          serviceInternalId: instanceServiceInternalId,
          serviceRate: instanceServiceRate,
          is_free_job: instanceIsFree,
          jobType: 'scheduled_instance',
          scheduledJobId: doc.id,
          date: todayStr,
          status: 'scheduled',
          syncedWithNetSuite: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          operatorNetSuiteId: null,
          operatorName: null,
          operatorEmail: null,
          operatorPhone: null
        });

        generatedCount++;
        operationsInBatch++;

        // Commit every 50 jobs so progress is persisted incrementally
        if (operationsInBatch >= 50) {
          await batch.commit();
          batch = db.batch();
          operationsInBatch = 0;
        }
      }
    }
  }

  if (operationsInBatch > 0) {
    await batch.commit();
  }

  console.log(`Generated ${generatedCount} daily scheduled jobs for ${todayStr}`);

  // Safeguard: Check all jobs scheduled for today and cancel any whose company access has been revoked
  try {
    const todayJobsSnap = await jobsRef
      .where('date', '==', todayStr)
      .where('status', 'in', ['scheduled', 'pending'])
      .get();

    for (const jobDoc of todayJobsSnap.docs) {
      const jData = jobDoc.data();
      const compId = jData.customer_id || jData.customer?.netsuiteId || jData.customer?.id || jData.parent_id;
      if (compId && compId !== 'test_standalone_customer') {
        let accessStatus = companyAccessCache.get(compId);
        if (!accessStatus) {
          accessStatus = await isCompanyLocalMileAccessRevoked(db, compId);
          companyAccessCache.set(compId, accessStatus);
        }
        if (accessStatus.isRevoked) {
          console.log(`[generateDailyScheduledJobs] Cancelling job instance ${jobDoc.id} for company ${compId}: ${accessStatus.reason}`);
          await jobDoc.ref.update({
            status: 'cancelled',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            cancelledBy: 'system_access_revoked',
            cancelReason: accessStatus.reason || 'Company LocalMile access removed'
          });
          await cleanupJobsAndSchedulesForCancelledCompany(db, compId, accessStatus.reason);
        }
      }
    }
  } catch (err) {
    console.error(`[generateDailyScheduledJobs] Error checking today's jobs for cancelled company access:`, err);
  }
});

// Logic: sendSupportEmail
export const sendSupportEmail = onCall({
  invoker: "public",
  secrets: [prospectplusApiKey],
}, async (request) => {
  console.log("[Support Email] Function triggered");

  const { message, subject, jobId, metadata, to, cc, html } = request.data;
  console.log(`[Support Email] Data: jobId=${jobId}, subject=${subject}, to=${to}, cc=${cc}`);

  if (!message && !html) {
    console.warn("[Support Email] Missing message or html");
    throw new HttpsError("invalid-argument", "Message or html is required.");
  }

  // If unauthenticated, validate that the message is only sent to predefined support email addresses to prevent spam relaying
  // unless a valid jobId or job metadata is provided (which ties the request to a specific job in LocalMile.Plus)
  if (!request.auth && !jobId && !metadata?.customerId && !metadata?.companyName) {
    let checkRecipients: string[] = [];
    if (to) {
      checkRecipients = Array.isArray(to) ? to : [to];
    } else {
      checkRecipients = ["michael.mcdaid@mailplus.com.au", "kerry.oneill@mailplus.com.au", "dispatcher@mailplus.com.au"];
    }

    const allowedRecipients = [
      "ankith.ravindran@mailplus.com.au",
      "ankith.ravindran@maillplus.com.au",
      "michael.mcdaid@mailplus.com.au",
      "kerry.oneill@mailplus.com.au",
      "dispatcher@mailplus.com.au",
      "mailplusit@mailplus.com.au",
      "popie.popie@mailplus.com.au",
      "fiona.harrison@mailplus.com.au"
    ];

    const isAllowed = checkRecipients.every(r => allowedRecipients.includes(r.trim().toLowerCase()));
    if (!isAllowed) {
      console.warn("[Support Email] Blocked unauthenticated email transmission to unauthorized recipients:", checkRecipients);
      throw new HttpsError("permission-denied", "Unauthenticated support requests can only be sent to authorized support email addresses.");
    }
  }

  try {
    let recipients: string[] = [];
    if (to) {
      recipients = Array.isArray(to) ? to : [to];
    } else {
      recipients = ["michael.mcdaid@mailplus.com.au", "kerry.oneill@mailplus.com.au", "dispatcher@mailplus.com.au"];
    }

    // Build metadata section
    let metadataHtml = "";
    if (metadata) {
      metadataHtml = `
        <div style="background: #f8f9fa; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid #e9ecef;">
          <h4 style="margin-top: 0; color: #1A3D33;">Inquiry Metadata</h4>
          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            ${metadata.senderName ? `<tr><td style="padding: 4px 0; color: #666; width: 150px;"><strong>Sent By:</strong></td><td style="padding: 4px 0;">${metadata.senderName}</td></tr>` : ""}
            ${metadata.senderEmail ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Sender Email:</strong></td><td style="padding: 4px 0;">${metadata.senderEmail}</td></tr>` : ""}
            ${metadata.companyName ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Company:</strong></td><td style="padding: 4px 0;">${metadata.companyName}</td></tr>` : ""}
            ${metadata.lpoName ? `<tr><td style="padding: 4px 0; color: #666; width: 150px;"><strong>Parent Name:</strong></td><td style="padding: 4px 0;">${metadata.lpoName}</td></tr>` : ""}
            ${metadata.contactName ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Contact:</strong></td><td style="padding: 4px 0;">${metadata.contactName}</td></tr>` : ""}
            ${metadata.contactEmail ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Contact Email:</strong></td><td style="padding: 4px 0;">${metadata.contactEmail}</td></tr>` : ""}
            ${metadata.contactPhone ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Contact Phone:</strong></td><td style="padding: 4px 0;">${metadata.contactPhone}</td></tr>` : ""}
            ${metadata.serviceType ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Service Type:</strong></td><td style="padding: 4px 0;">${metadata.serviceType}</td></tr>` : ""}
            ${metadata.billing ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Billing:</strong></td><td style="padding: 4px 0;">${metadata.billing}</td></tr>` : ""}
            ${jobId ? `<tr><td style="padding: 4px 0; color: #666;"><strong>Job Reference:</strong></td><td style="padding: 4px 0;">${jobId}</td></tr>` : ""}
          </table>
        </div>
      `;
    }

    const htmlContent = html || `
      <div style="font-family: sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1A3D33;">${subject || "New Support Inquiry"}</h2>
        <p><strong>User:</strong> ${metadata?.senderName || "Unknown User"} (${request.auth?.token?.email || metadata?.senderEmail || "Unknown User"})</p>
        <p><strong>Company:</strong> ${metadata?.companyName || "N/A"}</p>
        
        ${metadataHtml}

        <p><strong>User Message:</strong></p>
        <div style="background: #fdfef0; padding: 20px; border-radius: 8px; border-left: 4px solid #EAF044; font-style: italic;">
          ${(message || "").replace(/\n/g, '<br>')}
        </div>
        <hr style="border: 0; border-top: 1px solid #eee; margin: 30px 0;">
        <p style="font-size: 12px; color: #999;">This email was sent via LocalMile.Plus Support System.</p>
      </div>
    `;

    const emailSubject = subject || `Inquiry from LocalMile.Plus User${jobId ? ` (Job Ref: ${jobId})` : ""}`;
    const leadId = metadata?.customerId || metadata?.leadId || "";

    console.log("[Support Email] Sending support email via ProspectPlus API...");
    const response = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        to: recipients.join(","),
        cc: cc ? (Array.isArray(cc) ? cc.join(",") : cc) : undefined,
        subject: emailSubject,
        html: htmlContent,
        from: 'localmile@mailplus.com.au',
        metadata: {
          customerId: leadId
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Support Email] ProspectPlus API failed with status ${response.status}:`, errText);
      throw new Error(`ProspectPlus API failed: ${errText}`);
    }

    const data = await response.json() as any;
    console.log("[Support Email] Support email sent successfully via ProspectPlus:", data);

    // Log to communications
    await logCommunication({
      from: "localmile@mailplus.com.au",
      to: recipients.join(","),
      subject: emailSubject,
      body: htmlContent,
      type: 'sent',
      metadata: {
        ...metadata,
        jobId,
        cc,
        type: 'support_inquiry'
      }
    });

    return { success: true };
  } catch (error: any) {
    console.error("Error sending support email:", error);
    throw new HttpsError("internal", error.message);
  }
});

// Logic: notifyMissingPoBox
export const notifyMissingPoBox = onCall({
  invoker: "public",
  cors: true,
  secrets: [prospectplusApiKey],
}, async (request) => {
  console.log("[Missing PO Box Notification] Function triggered");
  const { subcustomerName, subcustomerId, parentName, parentId, serviceName, userEmail } = request.data || {};

  const recipients = ["mailplusit@mailplus.com.au", "popie.popie@mailplus.com.au"];
  const subject = `ACTION REQUIRED: Missing PO Box Details for ${subcustomerName || 'Subcustomer'} (${serviceName || 'AMPO Service'})`;

  const htmlContent = `
    <div style="font-family: sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
      <h2 style="color: #d97706; margin-top: 0;">Missing PO Box Details Alert</h2>
      <p>A user logged in under parent account <strong>${parentName || 'Parent'}</strong> attempted to select or book a job for <strong>${serviceName || 'AMPO Service'}</strong>, but this service does not have linked PO Box address details in the system.</p>
      
      <div style="background: #fffbeb; border: 1px solid #fef3c7; border-radius: 6px; padding: 15px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #92400e; font-size: 16px;">Subcustomer & Service Details</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
          <tr><td style="padding: 6px 0; color: #666; width: 160px;"><strong>Subcustomer Name:</strong></td><td>${subcustomerName || 'N/A'}</td></tr>
          <tr><td style="padding: 6px 0; color: #666;"><strong>Subcustomer ID:</strong></td><td>${subcustomerId || 'N/A'}</td></tr>
          <tr><td style="padding: 6px 0; color: #666;"><strong>Parent Account:</strong></td><td>${parentName || 'N/A'} (ID: ${parentId || 'N/A'})</td></tr>
          <tr><td style="padding: 6px 0; color: #666;"><strong>Service Name:</strong></td><td><span style="background: #fef08a; padding: 2px 6px; border-radius: 4px; font-weight: bold;">${serviceName || 'AMPO Service'}</span></td></tr>
          <tr><td style="padding: 6px 0; color: #666;"><strong>Attempted By:</strong></td><td>${userEmail || 'Parent User'}</td></tr>
        </table>
      </div>

      <p style="color: #b45309; font-weight: bold;">Action Required:</p>
      <p>Please create/add the new PO Box address details for <strong>${subcustomerName || 'this subcustomer'}</strong> in NetSuite/system and resync so that the user can create jobs for this PO Box service.</p>
      
      <hr style="border: 0; border-top: 1px solid #eee; margin: 25px 0;">
      <p style="font-size: 12px; color: #999;">This is an automated notification sent via LocalMile.Plus.</p>
    </div>
  `;

  try {
    const response = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        to: recipients.join(","),
        subject: subject,
        html: htmlContent,
        from: 'localmile@mailplus.com.au'
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Missing PO Box Email] ProspectPlus API failed with status ${response.status}:`, errText);
      throw new Error(`ProspectPlus API failed: ${errText}`);
    }

    console.log("[Missing PO Box Email] Notification email sent successfully.");
    return { success: true, message: "Notification email sent to mailplusit@mailplus.com.au and popie.popie@mailplus.com.au" };
  } catch (err: any) {
    console.error("[Missing PO Box Email] Error sending notification:", err);
    return { success: false, error: err.message };
  }
});

// Logic: cancelJob
export const cancelJob = onCall({
  invoker: "public",
  cors: true,
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (request) => {
  console.log("[Cancel Job] Function triggered");

  if (!request.auth) {
    console.warn("[Cancel Job] Unauthenticated request");
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { jobId, reason, notes } = request.data;
  console.log(`[Cancel Job] Data: jobId=${jobId}, reason=${reason}`);

  if (!jobId || !reason) {
    console.warn("[Cancel Job] Missing required fields");
    throw new HttpsError("invalid-argument", "jobId and reason are required.");
  }

  const db = getDB();

  try {
    // 1. Retrieve job data & verify caller ownership or admin role before mutating
    const jobRef = db.collection('jobs').doc(jobId);
    const jobSnap = await jobRef.get();
    let targetRef: admin.firestore.DocumentReference;
    let jobData: any = null;

    if (jobSnap.exists) {
      targetRef = jobRef;
      jobData = jobSnap.data() || {};
    } else {
      // Check scheduled_jobs if not in jobs
      const schedRef = db.collection('scheduled_jobs').doc(jobId);
      const schedSnap = await schedRef.get();

      if (!schedSnap.exists) {
        throw new HttpsError("not-found", "Job not found in active jobs or schedules.");
      }

      targetRef = schedRef;
      jobData = schedSnap.data() || {};
    }

    const callerUid = request.auth.uid;
    const callerTokenRole = request.auth.token?.role;
    let isAdmin =
      SUPER_ADMIN_IDS.includes(callerUid) ||
      callerTokenRole === "admin" ||
      callerTokenRole === "superadmin";

    let callerData: any = null;
    if (!isAdmin) {
      const callerDoc = await db.collection("users").doc(callerUid).get();
      callerData = callerDoc.exists ? callerDoc.data() : null;
      const callerRole = callerData?.role;
      if (callerRole === "admin" || callerRole === "superadmin") {
        isAdmin = true;
      }
    }

    if (!isAdmin) {
      const callerCustomerId = extractStringId(callerData?.customer_id);
      const callerParentId = extractStringId(callerData?.parent_id);

      const jobCustomerIds = [
        extractStringId(jobData.customer_id),
        extractStringId(jobData.customer?.id),
        extractStringId(jobData.customer?.netsuiteId),
        extractStringId(jobData.netsuiteCustomerId),
      ].filter((id): id is string => Boolean(id));
      const jobParentId =
        extractStringId(jobData.parent_id) ||
        extractStringId(jobData.parentId);

      const isUidOwner = Boolean(jobData.uid && jobData.uid === callerUid);
      const isCustomerOwner = Boolean(callerCustomerId && jobCustomerIds.includes(callerCustomerId));
      const isParentOwner = Boolean(callerParentId && jobParentId && callerParentId === jobParentId);

      if (!isUidOwner && !isCustomerOwner && !isParentOwner) {
        console.warn(`[Cancel Job] Permission denied for uid=${callerUid} on job=${jobId}`);
        throw new HttpsError("permission-denied", "You do not have permission to cancel this job.");
      }
    }

    await targetRef.update({
      status: 'cancelled',
      cancellationReason: reason,
      cancellationNotes: notes || "",
      cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
      cancelledBy: request.auth.token.email || callerUid
    });

    // 2. Resolve Franchisee & Dispatcher recipients strictly server-side
    const uid = jobData.uid;
    let customerId =
      extractStringId(jobData.customer_id) ||
      extractStringId(jobData.customer?.id) ||
      extractStringId(jobData.customer?.netsuiteId) ||
      extractStringId(jobData.netsuiteCustomerId);
    let parentId =
      extractStringId(jobData.parent_id) ||
      extractStringId(jobData.parentId);
    let companyName =
      jobData.customer?.company ||
      jobData.companyName ||
      "";
    let franchiseeEmail =
      jobData.franchiseeEmail ||
      jobData.operatorEmail ||
      "";

    if (uid) {
      try {
        const userDoc = await db.collection("users").doc(uid).get();
        if (userDoc.exists) {
          const uData = userDoc.data();
          customerId = customerId || extractStringId(uData?.customer_id);
          parentId = parentId || extractStringId(uData?.parent_id);
          companyName = companyName || uData?.company || uData?.companyName || "";
          franchiseeEmail = franchiseeEmail || uData?.franchiseeEmail || "";
        }
      } catch (err) {
        console.error(`[Cancel Job] Error fetching user ${uid}:`, err);
      }
    }

    if (customerId) {
      try {
        const companyDoc = await db.collection("companies").doc(customerId).get();
        if (companyDoc.exists) {
          const companyData = companyDoc.data() || {};
          franchiseeEmail =
            companyData.franchiseeEmail ||
            companyData.customerServiceEmail ||
            companyData.email ||
            companyData.contactEmail ||
            franchiseeEmail;
          companyName = companyName || companyData.companyName || companyData.name || "";
          parentId = parentId || extractStringId(companyData.parent_id) || extractStringId(companyData.parentId);
        }
      } catch (err) {
        console.error(`[Cancel Job] Error fetching company ${customerId}:`, err);
      }
    }

    if (!franchiseeEmail && parentId) {
      try {
        const parentDoc = await db.collection("companies").doc(parentId).get();
        if (parentDoc.exists) {
          const parentData = parentDoc.data() || {};
          franchiseeEmail =
            parentData.franchiseeEmail ||
            parentData.customerServiceEmail ||
            parentData.email ||
            parentData.contactEmail ||
            "";
        }
      } catch (err) {
        console.error(`[Cancel Job] Error fetching parent company ${parentId}:`, err);
      }
    }

    const primaryRecipient = franchiseeEmail ? franchiseeEmail.trim() : "dispatcher@mailplus.com.au";
    const ccRecipient =
      franchiseeEmail && franchiseeEmail.trim().toLowerCase() !== "dispatcher@mailplus.com.au"
        ? "dispatcher@mailplus.com.au"
        : undefined;
    const userEmail = request.auth.token.email || "Unknown User";
    const displayCompany = companyName || "Job";
    const displayService = jobData.service || "";
    const displayDate = jobData.date || "";

    const subject = `JOB CANCELLATION: [Ref: ${jobId}] ${displayCompany}`;
    const rawHtml = `
      <div style="font-family: 'Fraunces', serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 12px; overflow: hidden;">
        <div style="background: #ff4757; color: white; padding: 20px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px;">Job Cancellation Notice</h1>
        </div>
        <div style="padding: 30px;">
          <p>Hello Franchisee & Dispatch Team,</p>
          <p>A job has been cancelled in the LocalMile.Plus portal.</p>
          
          <div style="background: #f8f9fa; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr><td style="padding: 8px 0; color: #666; width: 140px;"><strong>Job Reference:</strong></td><td style="padding: 8px 0;">#${jobId}</td></tr>
              ${displayCompany ? `<tr><td style="padding: 8px 0; color: #666;"><strong>Customer:</strong></td><td style="padding: 8px 0;">${displayCompany}</td></tr>` : ""}
              ${displayService ? `<tr><td style="padding: 8px 0; color: #666;"><strong>Service:</strong></td><td style="padding: 8px 0;">${displayService}</td></tr>` : ""}
              ${displayDate ? `<tr><td style="padding: 8px 0; color: #666;"><strong>Date:</strong></td><td style="padding: 8px 0;">${displayDate}</td></tr>` : ""}
              <tr><td style="padding: 8px 0; color: #666;"><strong>Cancelled By:</strong></td><td style="padding: 8px 0;">${userEmail}</td></tr>
            </table>
          </div>

          <div style="margin-top: 30px;">
            <h3 style="color: #ff4757; border-bottom: 2px solid #ff4757; padding-bottom: 8px; display: inline-block;">Cancellation Details</h3>
            <p><strong>Reason:</strong> ${reason}</p>
            ${notes ? `<p><strong>Notes:</strong></p><div style="background: #fffafa; padding: 15px; border-left: 4px solid #ff4757; font-style: italic;">${notes.replace(/\n/g, '<br>')}</div>` : ""}
          </div>

          <hr style="border: 0; border-top: 1px solid #eee; margin: 30px 0;">
          <p style="font-size: 14px; color: #666; text-align: center;">This is an automated notification from the LocalMile.Plus portal.</p>
        </div>
      </div>
    `;

    const taggedHtml = injectMetadataTag(rawHtml, {
      jobId,
      parentId,
      customerId
    });

    // 3. Send Email via ProspectPlus API + Nodemailer fallback
    let sentViaApi = false;
    try {
      console.log(`[Cancel Job] Sending cancellation email to ${primaryRecipient} (CC: ${ccRecipient || 'none'}) via ProspectPlus API...`);
      const sendEmailRes = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': prospectplusApiKey.value()
        },
        body: JSON.stringify({
          to: primaryRecipient,
          ...(ccRecipient ? { cc: ccRecipient } : {}),
          replyTo: 'localmile@mailplus.com.au',
          subject: subject,
          html: taggedHtml,
          from: 'localmile@mailplus.com.au',
          metadata: {
            customerId: customerId || '',
            jobId: jobId,
            type: 'job_cancelled'
          }
        })
      });

      if (sendEmailRes.ok) {
        sentViaApi = true;
        console.log("[Cancel Job] Successfully sent cancellation email via ProspectPlus API.");
      } else {
        console.error("[Cancel Job] ProspectPlus API send-email failed:", await sendEmailRes.text());
      }
    } catch (apiErr) {
      console.error("[Cancel Job] Error sending cancellation email via ProspectPlus API:", apiErr);
    }

    if (!sentViaApi) {
      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: "bookings@localmile.plus",
          pass: gmailAppPassword.value(),
        },
      });

      await transporter.sendMail({
        from: '"LocalMile.Plus Bookings" <localmile@mailplus.com.au>',
        to: primaryRecipient,
        ...(ccRecipient ? { cc: [ccRecipient] } : {}),
        replyTo: "bookings@localmile.plus",
        subject: subject,
        html: taggedHtml
      });
      console.log(`[Cancel Job] Email sent via direct Nodemailer fallback to ${primaryRecipient} (CC: ${ccRecipient || 'none'})`);
    }

    // 4. Attach email log to ProspectPlus DB if customerId is available
    if (customerId) {
      try {
        let prospectDb: admin.firestore.Firestore;
        try {
          prospectDb = admin.app("prospectplus").firestore();
        } catch {
          prospectDb = admin.initializeApp({
            projectId: "mailplus-outbound-leads-crm"
          }, "prospectplus").firestore();
        }

        const emailLogPayload = {
          subject: subject,
          bodyHtml: taggedHtml,
          sentAt: new Date().toISOString(),
          sender: 'localmile@mailplus.com.au',
          recipient: primaryRecipient,
          cc: ccRecipient || '',
          status: 'delivered',
          type: 'job_cancelled',
          jobId: jobId,
          companyName: displayCompany
        };

        const leadDoc = await prospectDb.collection("leads").doc(customerId).get();
        if (leadDoc.exists) {
          await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
        } else {
          const compDoc = await prospectDb.collection("companies").doc(customerId).get();
          if (compDoc.exists) {
            await prospectDb.collection("companies").doc(customerId).collection("emails").add(emailLogPayload);
          } else {
            await prospectDb.collection("leads").doc(customerId).collection("emails").add(emailLogPayload);
          }
        }
      } catch (dbAttachErr) {
        console.error("[Cancel Job] Error attaching cancellation email to ProspectPlus DB:", dbAttachErr);
      }
    }

    // 5. Log to communications
    await logCommunication({
      from: "bookings@localmile.plus",
      to: ccRecipient ? [primaryRecipient, ccRecipient] : [primaryRecipient],
      subject: subject,
      body: taggedHtml,
      type: 'sent',
      metadata: {
        jobId,
        parentId,
        customerId,
        companyName: displayCompany,
        franchiseeEmail: primaryRecipient,
        reason,
        type: 'cancellation'
      }
    });

    return { success: true };
  } catch (error: any) {
    console.error("Error in cancelJob:", error);
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError("internal", error.message);
  }
});

// Admin User Management Logic
const SUPER_ADMIN_IDS = ["lwOQ8j5MSIdOiyR0VZ1zEvfpx7A3", "sZMaBb6EQJPPh1r1b1gHme0C8gX2"];

/**
 * Validates if the calling user is a superadmin.
 */
const validateSuperAdmin = async (auth: any) => {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Authentication required.");
  }

  if (SUPER_ADMIN_IDS.includes(auth.uid)) return true;

  const db = getDB();
  const userDoc = await db.collection("users").doc(auth.uid).get();
  const userData = userDoc.data();

  if (userData?.role !== "superadmin" && userData?.role !== "admin") {
    throw new HttpsError("permission-denied", "Only superadmins and admins can perform this action.");
  }

  return true;
};

// Logic: adminCreateUser
export const adminCreateUser = onCall({
  invoker: "public",
  cors: true,
  secrets: [gmailAppPassword],
}, async (request) => {
  await validateSuperAdmin(request.auth);

  const { email, password, role, parent_id } = request.data;

  if (!email || !password || !role) {
    throw new HttpsError("invalid-argument", "Missing required fields (email, password, role).");
  }

  try {
    console.log(`[Admin] Creating user: ${email} with role: ${role}`);

    // 1. Create user in Firebase Auth
    const userRecord = await admin.auth().createUser({
      email,
      password,
      displayName: email.split('@')[0],
    });

    // 2. Create record in Firestore
    const db = getDB();
    await db.collection("users").doc(userRecord.uid).set({
      uid: userRecord.uid,
      email: email.toLowerCase(),
      role: role,
      parent_id: (role === 'admin' || role === 'superadmin') ? '' : parent_id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      hasCompletedTour: false
    });

    // 3. Send Invitation Email
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: "bookings@localmile.plus",
        pass: gmailAppPassword.value(),
      },
    });

    const signInLink = "https://localmile.plus/signin";
    const isAdminUser = role === 'admin' || role === 'superadmin';

    const credentialsHtml = isAdminUser ? `
            <div style="background-color: #f4f7f6; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin: 25px 0;">
              <h3 style="margin-top: 0; margin-bottom: 12px; color: #1a3d33; font-size: 15px; text-transform: uppercase; letter-spacing: 0.5px;">Your Account Credentials</h3>
              <p style="margin: 6px 0; font-size: 14px; color: #333;"><strong>Email:</strong> ${email}</p>
              <p style="margin: 6px 0; font-size: 14px; color: #333;"><strong>Temporary Password:</strong> <code style="background: #e2e8f0; padding: 2px 6px; border-radius: 4px; font-family: monospace;">${password}</code></p>
            </div>
    ` : '';

    const mailOptions = {
      from: '"LocalMile.Plus" <localmile@mailplus.com.au>',
      to: email,
      subject: "Welcome to LocalMile.Plus - Your Account is Ready",
      html: `
        <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333; line-height: 1.6;">
          <div style="background-color: #1a3d33; padding: 40px; text-align: center; border-top-left-radius: 12px; border-top-right-radius: 12px;">
            <h1 style="color: #ffffff; margin: 0; font-weight: 300; letter-spacing: 2px;">LocalMile<span style="color: #EAF044; font-weight: bold;">.Plus</span></h1>
          </div>
          <div style="padding: 40px; background: #ffffff; border: 1px solid #f0f0f0; border-bottom-left-radius: 12px; border-bottom-right-radius: 12px;">
            <h2 style="color: #1a3d33; margin-top: 0;">Welcome aboard!</h2>
            <p>Your account for the LocalMile.Plus portal has been created. You can now sign in to manage your logistics operations.</p>
            
            ${credentialsHtml}

            <div style="margin: 30px 0; text-align: center;">
              <a href="${signInLink}" style="background-color: #1a3d33; color: #ffffff; padding: 16px 32px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">SIGN IN TO PORTAL</a>
            </div>

            <p style="font-size: 14px; color: #666;"><strong>Note:</strong> ${isAdminUser ? 'For security reasons, we recommend changing your password after signing in, or you can click' : 'If you would like to set your own secure password, simply click'} <strong>"Forgot Password"</strong> on the sign-in page and follow the instructions.</p>
            
            <hr style="border: 0; border-top: 1px solid #eee; margin: 30px 0;">
            <p style="font-size: 12px; color: #999; text-align: center;">
              &copy; ${new Date().getFullYear()} LocalMile.Plus. All rights reserved.
            </p>
          </div>
        </div>
      `,
    };

    try {
      await transporter.sendMail(mailOptions);
      console.log(`[Admin] Invitation email sent to ${email}`);
    } catch (emailError) {
      console.error("[Admin] Failed to send invitation email:", emailError);
      // We don't throw here because the user is already created
    }

    return { success: true, uid: userRecord.uid };
  } catch (error: any) {
    console.error("[Admin Create User Error]:", error);
    if (error.code === "auth/email-already-in-use") {
      throw new HttpsError("already-exists", "The email address is already in use by another account.");
    }
    if (error.code === "auth/invalid-email") {
      throw new HttpsError("invalid-argument", "The provided email address is invalid.");
    }
    if (error.code === "auth/weak-password") {
      throw new HttpsError("invalid-argument", "The password must be at least 6 characters long.");
    }
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError("internal", error.message || "Failed to create user.");
  }
});

export const adminUpdateUser = onCall({
  invoker: "public",
  cors: true,
}, async (request) => {
  await validateSuperAdmin(request.auth);

  const { uid, email } = request.data;

  if (!uid || !email) {
    throw new HttpsError("invalid-argument", "Missing required fields (uid, email).");
  }

  try {
    console.log(`[Admin] Updating user: ${uid} with new email: ${email}`);

    // 1. Update in Firebase Auth
    await admin.auth().updateUser(uid, {
      email: email,
    });

    // 2. Update in Firestore
    const db = getDB();
    await db.collection("users").doc(uid).update({
      email: email.toLowerCase(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return { success: true };
  } catch (error: any) {
    console.error("[Admin Update User Error]:", error);
    throw new HttpsError("internal", error.message || "Failed to update user.");
  }
});


// Logic: adminResetPassword
export const adminResetPassword = onCall({
  invoker: "public",
  cors: true,
}, async (request) => {
  await validateSuperAdmin(request.auth);

  const { uid, newPassword } = request.data;

  if (!uid || !newPassword) {
    throw new HttpsError("invalid-argument", "Missing UID or new password.");
  }

  try {
    console.log(`[Admin] Resetting password for user UID: ${uid}`);

    await admin.auth().updateUser(uid, {
      password: newPassword
    });

    return { success: true };
  } catch (error: any) {
    console.error("[Admin Reset Password Error]:", error);
    throw new HttpsError("internal", error.message || "Failed to reset password.");
  }
});

// Logic: requestPasswordReset
export const requestPasswordResetHttp = onRequest({
  cors: true,
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (req, res) => {
  // Handle CORS preflight explicitly if needed (cors: true normally handles this, but let's be safe and return early on OPTIONS)
  if (req.method === 'OPTIONS') {
    res.status(204).send();
    return;
  }

  const { email, origin } = req.body || {};

  if (!email) {
    res.status(400).json({ error: "The function must be called with an email address." });
    return;
  }

  try {
    // 0. Verify user exists in Firebase Auth (or auto-provision if they have active proof_upload_access)
    try {
      await admin.auth().getUserByEmail(email);
    } catch (lookupErr: any) {
      if (lookupErr?.code === 'auth/user-not-found') {
        const dbCheck = getDB();
        const accessSnap = await dbCheck
          .collection("companies")
          .doc("1868657")
          .collection("proof_upload_access")
          .doc(email.toLowerCase().trim())
          .get();

        if (accessSnap.exists && accessSnap.data()?.active === true) {
          const accessData = accessSnap.data() || {};
          const createdUser = await admin.auth().createUser({
            email: email.trim(),
            displayName: (accessData.label || "Operator").toString(),
            emailVerified: true,
          });
          await dbCheck.collection("users").doc(createdUser.uid).set({
            email: email.trim(),
            name: (accessData.label || "Operator").toString(),
            role: "operator",
            parent_id: "1868657",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          }, { merge: true });
          console.log(`[Auth] Auto-provisioned operator Auth account for ${email} (${createdUser.uid})`);
        } else {
          res.status(404).json({ error: "No account found with that email address." });
          return;
        }
      } else {
        throw lookupErr;
      }
    }

    // 1. Generate the reset link using a validated allowlisted origin
    const safeOrigin = resolveAllowedOrigin(origin);
    const actionCodeSettings = {
      url: `${safeOrigin}/signin`,
      handleCodeInApp: false,
    };
    console.log(`[Auth] Generating password reset link for: ${email} with redirect: ${actionCodeSettings.url}`);
    let link = await admin.auth().generatePasswordResetLink(email, actionCodeSettings);

    // Route the user to our branded /reset-password page instead of Firebase's default /__/auth/action page
    try {
      const parsedLink = new URL(link);
      const oobCode = parsedLink.searchParams.get("oobCode");
      const mode = parsedLink.searchParams.get("mode") || "resetPassword";
      if (oobCode) {
        link = `${safeOrigin}/reset-password?mode=${encodeURIComponent(mode)}&oobCode=${encodeURIComponent(oobCode)}`;
      }
    } catch (urlErr) {
      console.warn("[Auth] Could not rewrite reset link to /reset-password:", urlErr);
    }

    // 2. Fetch leadId from user document if exists
    const db = getDB();
    const userSnap = await db.collection("users")
      .where("email", "==", email)
      .limit(1)
      .get();
    
    let leadId = "";
    if (!userSnap.empty) {
      leadId = userSnap.docs[0].data().leadId || "";
    }

    // 3. Prepare custom email HTML
    const htmlContent = `
        <div style="font-family: 'Fraunces', serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #333;">
          <!-- Header -->
          <div style="background-color: #095c7b; padding: 40px 20px; text-align: center;">
            <h1 style="margin: 0; font-size: 32px; letter-spacing: 2px;">
              <span style="color: #ffffff;">LocalMile</span><span style="color: #EAF044;">.Plus</span>
            </h1>
          </div>

          <!-- Body -->
          <div style="padding: 40px 30px; text-align: center;">
            <h2 style="color: #a5d6a7; font-size: 24px; margin-bottom: 20px;">Password Reset Request</h2>
            <p style="color: #cccccc; font-size: 16px; line-height: 1.6; margin-bottom: 30px;">
              We received a request to reset the password for your LocalMile.Plus account. Click the button below to choose a new password.
            </p>
            
            <div style="margin: 40px 0;">
              <a href="${link}" style="background-color: #095c7b; color: #EAF044; padding: 16px 32px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 16px; display: inline-block; border: 1px solid #EAF044;">
                RESET MY PASSWORD
              </a>
            </div>

            <div style="margin-top: 40px; color: #888888; font-size: 15px; line-height: 1.6;">
              <p>If you didn't request this, you can safely ignore this email. Your password will not change until you access the link above and create a new one.</p>
              <p style="margin-top: 20px; font-size: 14px; color: #666666;">This link will expire in 1 hour.</p>
            </div>
          </div>

          <!-- Footer -->
          <div style="background-color: #1c1c1e; padding: 30px 20px; text-align: center; border-top: 1px solid #333;">
            <p style="margin: 0; color: #999999; font-size: 14px; font-weight: bold;">
              LocalMile.Plus | Premium Logistics Solutions
            </p>
            <p style="margin: 5px 0 20px 0; color: #666666; font-size: 13px;">
              Powered by MailPlus Australia
            </p>
            <p style="margin: 0; color: #444444; font-size: 12px;">
              © 2026 LocalMile.Plus. All rights reserved.
            </p>
          </div>
        </div>
      `;

    // 4. Send email via ProspectPlus API
    console.log(`[Auth] Routing password reset email for ${email} via ProspectPlus API...`);
    const response = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        to: email,
        subject: "Reset your LocalMile.Plus password",
        html: htmlContent,
        from: 'localmile@mailplus.com.au',
        metadata: {
          customerId: leadId
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Auth] ProspectPlus Email API failed with status ${response.status}:`, errText);
      throw new Error(`ProspectPlus API failed: ${errText}`);
    }

    const data = await response.json() as any;
    console.log(`[Auth] Password reset email sent successfully via ProspectPlus:`, data);

    // 5. Log to communications
    await logCommunication({
      from: "localmile@mailplus.com.au",
      to: email,
      subject: "Reset your LocalMile.Plus password",
      body: htmlContent,
      type: 'sent',
      metadata: {
        customerId: leadId
      }
    });

    res.status(200).json({ success: true });
  } catch (error: any) {
    console.error("[Request Password Reset Error]:", error);
    // For security, don't reveal if user-not-found, but return 200
    if (error.code === 'auth/user-not-found') {
      res.status(200).json({ success: true });
      return;
    }
    res.status(500).json({ error: error.message || "Failed to generate password reset link." });
  }
});

const processIncomingEmails = async () => {
  try {
    console.log("[IMAP Polling] Checking for new emails...");
    const config = {
      imap: {
        user: 'bookings@localmile.plus',
        password: gmailAppPassword.value(),
        host: 'imap.gmail.com',
        port: 993,
        tls: true,
        authTimeout: 5000,
        tlsOptions: { rejectUnauthorized: false }
      }
    };

    const connection: ImapSimple = await connect(config);
    await connection.openBox('INBOX');

    // Search for unread messages
    const searchCriteria = ['UNSEEN'];
    const fetchOptions = {
      bodies: ['HEADER', 'TEXT', ''],
      markSeen: true
    };

    const messages = await connection.search(searchCriteria, fetchOptions);
    console.log(`[IMAP Polling] Found ${messages.length} unread messages.`);

    for (const msg of messages) {
      const all = msg.parts.find(part => part.which === '');
      const id = msg.attributes.uid;

      if (all) {
        const parsed = await simpleParser(all.body);
        const html = parsed.html || parsed.textAsHtml || parsed.text || "";

        // Extract Metadata from hidden tag if it exists
        const metadataMatch = html.match(/<!-- LPO_CONNECT_METADATA: (.*?) -->/);
        let metadata = {};
        if (metadataMatch) {
          try {
            metadata = JSON.parse(metadataMatch[1]);
          } catch (e) {
            console.error("Failed to parse metadata", e);
          }
        }

        // Log to Communications
        await logCommunication({
          from: parsed.from?.text || "Unknown",
          to: 'bookings@localmile.plus',
          subject: parsed.subject || "No Subject",
          body: html,
          type: 'received',
          metadata: metadata,
          threadId: parsed.messageId || `imap_${id}`
        });

        console.log(`[IMAP Polling] Ingested email: ${parsed.subject}`);
      }
    }

    connection.end();
  } catch (error) {
    console.error("[IMAP Polling Error]:", error);
  }
};

// Logic: pollGmailInbox (Scheduled every 2 minutes to stay within limits)
export const pollGmailInbox = onSchedule({
  schedule: "*/2 * * * *", // Every 2 minutes
  timeZone: "Australia/Sydney",
  secrets: [gmailAppPassword],
}, async (event) => {
  await processIncomingEmails();
});

// Logic: ingestGmailEmail (Legacy/Fallback for Push)
export const ingestGmailEmail = onRequest({
  secrets: [gmailAppPassword],
  cors: true,
}, async (req, res) => {
  await processIncomingEmails();
  res.status(200).send("OK");
});

// Logic: syncRecentEmails (Manual trigger to pull last 50 messages)
export const syncRecentEmails = onCall({
  secrets: [gmailAppPassword],
}, async (request) => {
  await validateSuperAdmin(request.auth);

  try {
    const config = {
      imap: {
        user: 'bookings@localmile.plus',
        password: gmailAppPassword.value(),
        host: 'imap.gmail.com',
        port: 993,
        tls: true,
        authTimeout: 10000,
        tlsOptions: { rejectUnauthorized: false }
      }
    };

    const connection: ImapSimple = await connect(config);

    // 1. Sync Inbox
    await connection.openBox('INBOX');
    const inboxMessages = await connection.search(['ALL'], { bodies: ['HEADER', 'TEXT', ''], struct: true });
    const recentInbox = inboxMessages.slice(-50);

    for (const msg of recentInbox) {
      const all = msg.parts.find(part => part.which === '');
      if (all) {
        const parsed = await simpleParser(all.body);
        const html = parsed.html || parsed.textAsHtml || parsed.text || "";
        const metadataMatch = html.match(/<!-- LPO_CONNECT_METADATA: (.*?) -->/);
        let metadata = {};
        if (metadataMatch) { try { metadata = JSON.parse(metadataMatch[1]); } catch (e) { } }

        await logCommunication({
          from: parsed.from?.text || "Unknown",
          to: 'bookings@localmile.plus',
          subject: parsed.subject || "No Subject",
          body: html,
          type: 'received',
          metadata: metadata,
          threadId: parsed.messageId || `imap_in_${msg.attributes.uid}`,
          timestamp: parsed.date || new Date()
        });
      }
    }

    // 2. Sync Sent Mail
    try {
      await connection.openBox('[Gmail]/Sent Mail');
      const sentMessages = await connection.search(['ALL'], { bodies: ['HEADER', 'TEXT', ''], struct: true });
      const recentSent = sentMessages.slice(-50);

      for (const msg of recentSent) {
        const all = msg.parts.find(part => part.which === '');
        if (all) {
          const parsed = await simpleParser(all.body);
          const html = parsed.html || parsed.textAsHtml || parsed.text || "";
          const metadataMatch = html.match(/<!-- LPO_CONNECT_METADATA: (.*?) -->/);
          let metadata = {};
          if (metadataMatch) { try { metadata = JSON.parse(metadataMatch[1]); } catch (e) { } }

          await logCommunication({
            from: 'bookings@localmile.plus',
            to: Array.isArray(parsed.to) ? parsed.to.map(t => t.text).join(', ') : (parsed.to?.text || "Unknown"),
            subject: parsed.subject || "No Subject",
            body: html,
            type: 'sent',
            metadata: metadata,
            threadId: parsed.messageId || `imap_sent_${msg.attributes.uid}`,
            timestamp: parsed.date || new Date()
          });
        }
      }
    } catch (e) {
      console.warn("Could not access Sent Mail folder (might be named differently)", e);
    }

    connection.end();
    return { success: true };
  } catch (error: any) {
    console.error("[Manual Sync Error]:", error);
    throw new HttpsError("internal", error.message);
  }
});

// Logic: respondToCommunication (Reply/Forward from Dashboard)
export const respondToCommunication = onCall({
  secrets: [gmailAppPassword],
}, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Auth required.");

  const { to, subject, body, metadata, threadId } = request.data;
  if (!to || !subject || !body) {
    throw new HttpsError("invalid-argument", "Missing required fields (to, subject, body).");
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: 'bookings@localmile.plus',
      pass: gmailAppPassword.value(),
    },
  });

  // Inject metadata for future tracking if it exists
  let enrichedBody = body;
  if (metadata) {
    enrichedBody += `\n\n<!-- LPO_CONNECT_METADATA: ${JSON.stringify(metadata)} -->`;
  }

  const mailOptions = {
    from: '"LocalMile.Plus Support" <localmile@mailplus.com.au>',
    to,
    subject,
    html: enrichedBody,
    headers: {
      'In-Reply-To': threadId,
      'References': threadId
    }
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log(`[Dashboard Response] Email sent: ${info.messageId}`);

    // Log the sent email
    await logCommunication({
      from: 'bookings@localmile.plus',
      to,
      subject,
      body: enrichedBody,
      type: 'sent',
      metadata: metadata || {},
      threadId: threadId || info.messageId
    });

    return { success: true, messageId: info.messageId };
  } catch (error: any) {
    console.error("[Dashboard Response Error]:", error);
    throw new HttpsError("internal", error.message);
  }
});

// Logic: summarizeCommunication (AI Summarization)
export const summarizeCommunication = onCall({
  secrets: [geminiApiKey],
}, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Auth required.");

  const { communicationId, text } = request.data;
  if (!text) throw new HttpsError("invalid-argument", "Text required.");

  console.log(`[AI Summary] Summarizing communication: ${communicationId}`);

  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiApiKey.value()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [{ text: `Please provide a concise, professional summary of the following logistics email. Highlight the Job ID, Customer Name, and any urgent action items: \n\n ${text}` }]
        }]
      })
    });

    const result = await response.json() as any;
    const summary = result.candidates?.[0]?.content?.parts?.[0]?.text || "Failed to generate summary.";

    if (communicationId) {
      const db = getDB();
      await db.collection("communications").doc(communicationId).update({ aiSummary: summary });
    }

    return { summary };
  } catch (error: any) {
    console.error("[AI Summary Error]:", error);
    throw new HttpsError("internal", "Failed to generate summary.");
  }
});

// Logic: setupGmailWatch (Utility - Now disabled as we use Polling)
export const setupGmailWatch = onCall(async (request) => {
  return { success: true, message: "Polling is active. No manual watch setup required." };
});

/**
 * HELPER: Fetch Daily Job Data for Reports
 */
async function fetchDailyJobReportData(statuses: string[]) {
  const db = getDB();
  const sydneyTimeFormatter = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  const parts = sydneyTimeFormatter.formatToParts(new Date());
  let year = '', month = '', day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
  }
  const todayStr = `${year}-${month}-${day}`;

  console.log(`[Daily Report] Fetching jobs for ${todayStr} with statuses: ${statuses.join(', ')}`);

  const jobsSnapshot = await db.collection('jobs')
    .where('date', '==', todayStr)
    .where('status', 'in', statuses)
    .get();

  const allDocs: any[] = [...jobsSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id, docSource: 'jobs' }))];

  // Also fetch from requests if pending is in statuses
  if (statuses.includes('pending')) {
    const requestsSnapshot = await db.collection('requests')
      .where('date', '==', todayStr)
      .where('status', '==', 'pending')
      .get();
    allDocs.push(...requestsSnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id, docSource: 'requests' })));
  }

  const jobsData: any[] = [];
  const lpoCache: { [key: string]: string } = {};
  const customerCache: { [key: string]: any } = {};

  for (const data of allDocs) {
    let lpoName = data.lpo_name;

    if (!lpoName && data.parent_id) {
      if (lpoCache[data.parent_id]) {
        lpoName = lpoCache[data.parent_id];
      } else {
        const lpoDoc = await db.collection('companies').doc(data.parent_id).get();
        lpoName = lpoDoc.data()?.name || lpoDoc.data()?.companyName || "Unknown Parent";
        lpoCache[data.parent_id] = lpoName;
      }
    }

    let franchisee = data.customer?.franchiseeText;
    if (!franchisee || franchisee === "N/A") {
      const parentId = data.parent_id;
      const cid = data.netsuiteCustomerId || data.customer?.netsuiteId || data.customerId;

      if (parentId && cid) {
        const cacheKey = `${parentId}_${cid}`;
        if (customerCache[cacheKey]) {
          franchisee = customerCache[cacheKey].franchiseeText;
        } else {
          try {
            const cidStr = cid.toString();
            const cidNum = parseInt(cidStr);
            const custQuery = db.collection("companies").doc(parentId).collection("customers");

            let custSnap = await custQuery.where("companyId", "in", [cidStr, cidNum]).limit(1).get();
            if (custSnap.empty) {
              custSnap = await custQuery.where("customerInternalId", "in", [cidStr, cidNum]).limit(1).get();
            }

            if (!custSnap.empty) {
              const custData = custSnap.docs[0].data();
              franchisee = custData.franchiseeText;
              customerCache[cacheKey] = custData;
            }
          } catch (e) {
            console.error(`[Daily Report] Error fetching customer ${cid} for LPO ${parentId}:`, e);
          }
        }
      }
    }

    jobsData.push({
      id: data.id,
      lpoName: lpoName || "N/A",
      customerName: data.customer?.company || data.customer?.companyName || "Unknown Customer",
      franchisee: franchisee || "N/A",
      status: data.status,
      service: data.service,
      parentId: data.parent_id
    });
  }

  // Sort by LPO Name then Customer Name
  jobsData.sort((a, b) => {
    if (a.lpoName !== b.lpoName) return a.lpoName.localeCompare(b.lpoName);
    return a.customerName.localeCompare(b.customerName);
  });

  return { todayStr, jobs: jobsData };
}

/**
 * DAILY REPORT: 12:15 PM Sydney Time (Weekdays)
 * Shows all jobs still in "Scheduled" status.
 */
export const sendScheduledJobsReport = onSchedule({
  schedule: "15 12 * * 1-5",
  timeZone: "Australia/Sydney",
  secrets: [gmailAppPassword],
}, async (event) => {
  const { todayStr, jobs } = await fetchDailyJobReportData(['scheduled', 'pending']);

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "bookings@localmile.plus",
      pass: gmailAppPassword.value(),
    },
  });

  const reportDate = new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const recipient = "dispatcher@mailplus.com.au";

  let jobRows = "";
  jobs.forEach(job => {
    jobRows += `
      <tr>
        <td style="padding: 12px; border-bottom: 1px solid #eee;">${job.lpoName}</td>
        <td style="padding: 12px; border-bottom: 1px solid #eee;"><strong>${job.customerName}</strong></td>
        <td style="padding: 12px; border-bottom: 1px solid #eee;">${job.franchisee}</td>
        <td style="padding: 12px; border-bottom: 1px solid #eee; font-family: monospace; color: #666;">#${job.id.substring(0, 8).toUpperCase()}</td>
      </tr>
    `;
  });

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        .container { font-family: 'Fraunces', serif; max-width: 700px; margin: 0 auto; color: #333; }
        .header { background-color: #095c7b; padding: 30px; border-radius: 12px 12px 0 0; text-align: center; }
        .header h1 { color: #ffffff; margin: 0; font-size: 24px; font-weight: 300; }
        .header span { color: #EAF044; font-weight: bold; }
        .alert-bar { background-color: #fffbeb; border-left: 4px solid #EAF044; padding: 20px; margin: 20px 0; }
        .stats { display: flex; gap: 20px; margin-bottom: 30px; }
        .stat-box { background: #f8f9fa; padding: 15px; border-radius: 8px; flex: 1; text-align: center; border: 1px solid #eee; }
        .stat-value { font-size: 24px; font-weight: bold; color: #095c7b; }
        .stat-label { font-size: 12px; color: #666; text-transform: uppercase; }
        table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 14px; }
        th { text-align: left; background: #f4f7f8; padding: 12px; color: #095c7b; font-weight: bold; }
        .footer { padding: 30px; text-align: center; font-size: 12px; color: #999; background: #f4f7f8; border-radius: 0 0 12px 12px; margin-top: 30px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>LocalMile<span>.Plus</span> | Daily Manifest Alert</h1>
        </div>
        <div class="alert-bar">
          <p style="margin: 0; color: #854d0e;"><strong>Action Required:</strong> The following jobs are still in <strong>Pending</strong> or <strong>Scheduled</strong> status for today. This means they have not yet been accepted by an operator or confirmed.</p>
        </div>
        <div class="stats">
          <div class="stat-box">
            <div class="stat-value">${jobs.length}</div>
            <div class="stat-label">Pending Acceptance</div>
          </div>
          <div class="stat-box">
            <div class="stat-value">${reportDate}</div>
            <div class="stat-label">Report Date</div>
          </div>
        </div>
        ${jobs.length > 0 ? `
          <table>
            <thead>
              <tr>
                <th>Parent</th>
                <th>Customer</th>
                <th>Franchisee</th>
                <th>Job Reference</th>
              </tr>
            </thead>
            <tbody>
              ${jobRows}
            </tbody>
          </table>
        ` : `<p style="text-align: center; padding: 40px; background: #fdfdfd; border: 1px dashed #ccc; border-radius: 8px;">All jobs for today have been accepted.</p>`}
        <div style="text-align: center; margin-top: 30px;">
          <a href="https://localmile.plus/dashboard" style="background: #095c7b; color: white; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: bold;">VIEW JOB MANAGER</a>
        </div>
        <div class="footer">
          <p>This is an automated system notification from LocalMile.Plus</p>
          <p>&copy; ${new Date().getFullYear()} LocalMile.Plus | Premium Logistics Solutions</p>
        </div>
      </div>
    </body>
    </html>
  `;

  const metadata = {
    type: 'daily_report_scheduled',
    date: todayStr,
    jobCount: jobs.length
  };

  const taggedHtml = injectMetadataTag(html, metadata);

  const mailOptions = {
    from: '"LocalMile.Plus Manifest" <localmile@mailplus.com.au>',
    to: recipient,
    subject: `[Action Required] Daily Manifest: Scheduled Jobs (${todayStr})`,
    html: taggedHtml,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[Daily Report] Scheduled jobs report sent to ${recipient}`);

    // Log to communications
    await logCommunication({
      from: "bookings@localmile.plus",
      to: recipient,
      subject: mailOptions.subject,
      body: taggedHtml,
      type: 'sent',
      metadata: metadata
    });
  } catch (error) {
    console.error("[Daily Report Error] Failed to send scheduled jobs report:", error);
  }
});

/**
 * DAILY REPORT: 4:30 PM Sydney Time (Weekdays)
 * Shows all jobs in "Accepted" or "In-Progress" status.
 */
export const sendInProgressJobsReport = onSchedule({
  schedule: "30 16 * * 1-5",
  timeZone: "Australia/Sydney",
  secrets: [gmailAppPassword],
}, async (event) => {
  const { todayStr, jobs } = await fetchDailyJobReportData(['accepted', 'in-progress']);

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "bookings@localmile.plus",
      pass: gmailAppPassword.value(),
    },
  });

  const reportDate = new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const recipient = "dispatcher@mailplus.com.au";

  let jobRows = "";
  jobs.forEach(job => {
    const statusPill = `<span style="background: ${job.status === 'in-progress' ? '#e0f2fe' : '#f0fdf4'}; color: ${job.status === 'in-progress' ? '#0369a1' : '#15803d'}; padding: 2px 8px; border-radius: 12px; font-size: 11px; text-transform: uppercase; font-weight: bold;">${job.status}</span>`;
    jobRows += `
      <tr>
        <td style="padding: 12px; border-bottom: 1px solid #eee;">${job.lpoName}</td>
        <td style="padding: 12px; border-bottom: 1px solid #eee;"><strong>${job.customerName}</strong></td>
        <td style="padding: 12px; border-bottom: 1px solid #eee;">${statusPill}</td>
        <td style="padding: 12px; border-bottom: 1px solid #eee; font-family: monospace; color: #666;">#${job.id.substring(0, 8).toUpperCase()}</td>
      </tr>
    `;
  });

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        .container { font-family: 'Fraunces', serif; max-width: 700px; margin: 0 auto; color: #333; }
        .header { background-color: #1A3D33; padding: 30px; border-radius: 12px 12px 0 0; text-align: center; }
        .header h1 { color: #ffffff; margin: 0; font-size: 24px; font-weight: 300; }
        .header span { color: #EAF044; font-weight: bold; }
        .info-bar { background-color: #f0f9ff; border-left: 4px solid #0ea5e9; padding: 20px; margin: 20px 0; }
        .stats { display: flex; gap: 20px; margin-bottom: 30px; }
        .stat-box { background: #f8f9fa; padding: 15px; border-radius: 8px; flex: 1; text-align: center; border: 1px solid #eee; }
        .stat-value { font-size: 24px; font-weight: bold; color: #1A3D33; }
        .stat-label { font-size: 12px; color: #666; text-transform: uppercase; }
        table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 14px; }
        th { text-align: left; background: #f4f7f8; padding: 12px; color: #1A3D33; font-weight: bold; }
        .footer { padding: 30px; text-align: center; font-size: 12px; color: #999; background: #f4f7f8; border-radius: 0 0 12px 12px; margin-top: 30px; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>LocalMile<span>.Plus</span> | Daily Progress Report</h1>
        </div>
        <div class="info-bar">
          <p style="margin: 0; color: #0369a1;"><strong>End of Day Update:</strong> Summary of jobs currently being performed or accepted for today.</p>
        </div>
        <div class="stats">
          <div class="stat-box">
            <div class="stat-value">${jobs.length}</div>
            <div class="stat-label">Active Jobs</div>
          </div>
          <div class="stat-box">
            <div class="stat-value">${reportDate}</div>
            <div class="stat-label">Report Date</div>
          </div>
        </div>
        ${jobs.length > 0 ? `
          <table>
            <thead>
              <tr>
                <th>Parent</th>
                <th>Customer</th>
                <th>Status</th>
                <th>Job Reference</th>
              </tr>
            </thead>
            <tbody>
              ${jobRows}
            </tbody>
          </table>
        ` : `<p style="text-align: center; padding: 40px; background: #fdfdfd; border: 1px dashed #ccc; border-radius: 8px;">No active jobs remaining for today.</p>`}
        <div style="text-align: center; margin-top: 30px;">
          <a href="https://localmile.plus/dashboard" style="background: #1A3D33; color: white; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: bold;">VIEW JOB MANAGER</a>
        </div>
        <div class="footer">
          <p>This is an automated system notification from LocalMile.Plus</p>
          <p>&copy; ${new Date().getFullYear()} LocalMile.Plus | Premium Logistics Solutions</p>
        </div>
      </div>
    </body>
    </html>
  `;

  const metadata = {
    type: 'daily_report_in_progress',
    date: todayStr,
    jobCount: jobs.length
  };

  const taggedHtml = injectMetadataTag(html, metadata);

  const mailOptions = {
    from: '"LocalMile.Plus Manifest" <localmile@mailplus.com.au>',
    to: recipient,
    subject: `Daily Manifest Update: Active Jobs (${todayStr})`,
    html: taggedHtml,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[Daily Report] In-progress report sent to ${recipient}`);

    // Log to communications
    await logCommunication({
      from: "bookings@localmile.plus",
      to: recipient,
      subject: mailOptions.subject,
      body: taggedHtml,
      type: 'sent',
      metadata: metadata
    });
  } catch (error) {
    console.error("[Daily Report Error] Failed to send in-progress report:", error);
  }
});

/**
 * DAILY PERFORMANCE REPORT: 6:00 AM Sydney Time (Daily)
 * Summarizes the previous day's performance for each LPO.
 */
export const sendDailyPerformanceReport = onSchedule({
  schedule: "0 6 * * *",
  timeZone: "Australia/Sydney",
  secrets: [gmailAppPassword],
}, async (event) => {
  const db = getDB();

  // 1. Calculate Yesterday in Sydney
  const sydneyTimeFormatter = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    year: 'numeric', month: '2-digit', day: '2-digit'
  });

  const now = new Date();
  const parts = sydneyTimeFormatter.formatToParts(now);
  let y = '', m = '', d = '';
  for (const part of parts) {
    if (part.type === 'year') y = part.value;
    if (part.type === 'month') m = part.value;
    if (part.type === 'day') d = part.value;
  }

  const todayInSydney = new Date(`${y}-${m}-${d}T00:00:00`);
  const yesterdayDate = new Date(todayInSydney);
  yesterdayDate.setDate(todayInSydney.getDate() - 1);

  const yParts = sydneyTimeFormatter.formatToParts(yesterdayDate);
  let yy = '', mm = '', dd = '';
  for (const part of yParts) {
    if (part.type === 'year') yy = part.value;
    if (part.type === 'month') mm = part.value;
    if (part.type === 'day') dd = part.value;
  }
  const yesterdayStr = `${yy}-${mm}-${dd}`;
  const displayDate = yesterdayDate.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  console.log(`[Performance Report] Generating for ${yesterdayStr}`);

  // 2. Fetch all jobs for yesterday
  const jobsSnapshot = await db.collection('jobs').where('date', '==', yesterdayStr).get();
  const jobsByLpo: { [key: string]: any[] } = {};

  jobsSnapshot.forEach(doc => {
    const data = doc.data();
    const parentId = data.parent_id;
    if (!parentId) return;
    if (!jobsByLpo[parentId]) jobsByLpo[parentId] = [];
    jobsByLpo[parentId].push({ id: doc.id, ...data });
  });

  // 3. Fetch all users to know who to notify
  const usersSnapshot = await db.collection('users').get();
  const usersByLpo: { [key: string]: string[] } = {};

  usersSnapshot.forEach(doc => {
    const data = doc.data();
    const parentId = data.parent_id;
    const email = data.email;
    if (parentId && email) {
      if (!usersByLpo[parentId]) usersByLpo[parentId] = [];
      usersByLpo[parentId].push(email);
    }
  });

  // 4. Fetch LPO names for better reporting
  const lpoSnapshot = await db.collection('companies').get();
  const lpoNames: { [key: string]: string } = {};
  lpoSnapshot.forEach(doc => {
    lpoNames[doc.id] = doc.data()?.name || "Unknown Parent";
  });

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "bookings@localmile.plus",
      pass: gmailAppPassword.value(),
    },
  });

  const headOfficeCC = ["dispatcher@mailplus.com.au", "michael.mcdaid@mailplus.com.au", "kerry.oneill@mailplus.com.au"];

  // 5. Generate and Send Reports
  for (const parentId in usersByLpo) {
    const recipientList = usersByLpo[parentId];
    const lpoJobs = jobsByLpo[parentId] || [];
    const lpoName = lpoNames[parentId] || "Your Parent Account";

    if (recipientList.length === 0 || lpoJobs.length === 0) continue;

    // Calculate Summary Stats
    const stats = {
      completed: lpoJobs.filter(j => j.status === 'completed').length,
      cancelled: lpoJobs.filter(j => j.status === 'cancelled').length,
      scheduled: lpoJobs.filter(j => j.status === 'scheduled').length,
      inProgress: lpoJobs.filter(j => j.status === 'in-progress').length,
    };

    let detailRows = "";
    lpoJobs.forEach(j => {
      const statusColor = j.status === 'completed' ? '#15803d' : (j.status === 'cancelled' ? '#dc2626' : '#92400e');
      detailRows += `
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #eee;">${j.customer?.company || 'Unknown'}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-transform: capitalize;">${j.service?.replace(/-/g, ' ')}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; color: ${statusColor}; font-weight: bold;">${j.status.toUpperCase()}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; font-family: monospace;">#${j.id.substring(0, 8).toUpperCase()}</td>
        </tr>
      `;
    });

    const html = `
      <div style="font-family: 'Fraunces', serif; max-width: 700px; margin: 0 auto; color: #333;">
        <div style="background-color: #1A3D33; padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">LocalMile.Plus | Performance Summary</h1>
          <p style="color: #EAF044; margin: 5px 0 0 0; font-weight: bold;">${lpoName}</p>
        </div>
        
        <div style="padding: 30px; background: white; border: 1px solid #eee;">
          <h2 style="margin-top: 0; color: #1A3D33; font-size: 18px;">Performance Review: ${displayDate}</h2>
          
          <div style="display: flex; gap: 10px; margin: 20px 0;">
            <div style="flex: 1; background: #f0fdf4; padding: 15px; border-radius: 8px; border: 1px solid #dcfce7; text-align: center;">
              <div style="font-size: 20px; font-weight: bold; color: #15803d;">${stats.completed}</div>
              <div style="font-size: 11px; color: #15803d; text-transform: uppercase;">Completed</div>
            </div>
            <div style="flex: 1; background: #fef2f2; padding: 15px; border-radius: 8px; border: 1px solid #fee2e2; text-align: center;">
              <div style="font-size: 20px; font-weight: bold; color: #dc2626;">${stats.cancelled}</div>
              <div style="font-size: 11px; color: #dc2626; text-transform: uppercase;">Cancelled</div>
            </div>
            <div style="flex: 1; background: #fffbeb; padding: 15px; border-radius: 8px; border: 1px solid #fef3c7; text-align: center;">
              <div style="font-size: 20px; font-weight: bold; color: #92400e;">${stats.scheduled + stats.inProgress}</div>
              <div style="font-size: 11px; color: #92400e; text-transform: uppercase;">Unfinished</div>
            </div>
          </div>

          <h3 style="font-size: 14px; color: #666; text-transform: uppercase; margin-top: 30px; border-bottom: 2px solid #EAF044; padding-bottom: 5px;">Daily Activity Log</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 10px;">
            <thead style="background: #f8fafb;">
              <tr>
                <th style="text-align: left; padding: 10px;">Customer</th>
                <th style="text-align: left; padding: 10px;">Service</th>
                <th style="text-align: left; padding: 10px;">Status</th>
                <th style="text-align: left; padding: 10px;">Ref</th>
              </tr>
            </thead>
            <tbody>
              ${detailRows || '<tr><td colspan="4" style="padding: 30px; text-align: center; color: #999;">No jobs recorded for this period.</td></tr>'}
            </tbody>
          </table>
          
          <div style="text-align: center; margin-top: 40px;">
            <a href="https://localmile.plus/dashboard" style="background: #1A3D33; color: white; padding: 12px 30px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">GO TO JOB MANAGER</a>
          </div>
        </div>

        <div style="padding: 30px; text-align: center; font-size: 12px; color: #999; background: #f4f7f8; border-radius: 0 0 12px 12px;">
          <p>This report was automatically generated by LocalMile.Plus for ${lpoName} users.</p>
          <p>&copy; ${new Date().getFullYear()} LocalMile.Plus | Premium Logistics Solutions</p>
        </div>
      </div>
    `;

    const metadata = {
      type: 'daily_performance_report',
      parentId: parentId,
      lpoName: lpoName,
      date: yesterdayStr,
      stats: stats
    };

    const taggedHtml = injectMetadataTag(html, metadata);

    const mailOptions = {
      from: '"LocalMile.Plus Reports" <localmile@mailplus.com.au>',
      to: recipientList.join(","),
      cc: headOfficeCC.join(","),
      subject: `Daily Performance Report: ${lpoName} (${yesterdayStr})`,
      html: taggedHtml,
    };

    try {
      await transporter.sendMail(mailOptions);
      console.log(`[Performance Report] Sent to ${lpoName} (${recipientList.length} users)`);

      // Log to communications
      await logCommunication({
        from: "bookings@localmile.plus",
        to: recipientList.join(","),
        subject: mailOptions.subject,
        body: taggedHtml,
        type: 'sent',
        metadata: metadata
      });
    } catch (error) {
      console.error(`[Performance Report Error] Failed for ${lpoName}:`, error);
    }
  }
});

/**
 * TEST TRIGGER: Manually trigger reports for verification.
 * Visit: .../testReports?type=scheduled|progress|performance
 */
export const testReports = onRequest({
  secrets: [gmailAppPassword],
  cors: true,
}, async (req, res) => {
  const { type } = req.query;

  try {
    if (type === 'scheduled') {
      // @ts-ignore - Triggering the internal handler
      await sendScheduledJobsReport({});
      res.send("Scheduled Jobs Report triggered. Check dispatcher@mailplus.com.au");
    } else if (type === 'progress') {
      // @ts-ignore - Triggering the internal handler
      await sendInProgressJobsReport({});
      res.send("In-Progress Jobs Report triggered. Check dispatcher@mailplus.com.au");
    } else if (type === 'performance') {
      // @ts-ignore - Triggering the internal handler
      await sendDailyPerformanceReport({});
      res.send("Daily Performance Report triggered. Check Parent user emails and CC list.");
    } else {
      res.status(400).send("Provide ?type=scheduled, ?type=progress, or ?type=performance");
    }
  } catch (error: any) {
    res.status(500).send(`Error triggering report: ${error.message}`);
  }
});

// Logic: verifyAddressServiceability (NetSuite API)
export const verifyAddressServiceability = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const {
    street,
    suite,
    city,
    state,
    zip,
    companyName,
    parentId,
    payment,
    firstName,
    lastName,
    email,
    phone
  } = request.data;

  if (!street || !city || !state || !zip || !firstName || !lastName || !email || !phone) {
    throw new HttpsError("invalid-argument", "Missing required fields for address verification.");
  }

  const url = new URL('https://1048144.extforms.netsuite.com/app/site/hosting/scriptlet.nl');
  url.searchParams.set('script', '2643');
  url.searchParams.set('deploy', '1');
  url.searchParams.set('compid', '1048144');
  url.searchParams.set('ns-at', 'AAEJ7tMQgGpiFMAEaj5fjluvuIQ5nWJX1tlMBVdZnRMcZiL7B4A');
  url.searchParams.set('address1', street);
  if (suite) {
    url.searchParams.set('address2', suite);
  }
  url.searchParams.set('city', city);
  url.searchParams.set('state', state);
  url.searchParams.set('zip', zip);
  if (companyName) {
    url.searchParams.set('companyName', companyName);
  }
  if (parentId) {
    url.searchParams.set('lpoid', parentId);
  }
  if (payment) {
    url.searchParams.set('payment', payment);
  }
  url.searchParams.set('firstname', firstName);
  url.searchParams.set('lastname', lastName);
  url.searchParams.set('email', email);
  url.searchParams.set('phone', phone);
  url.searchParams.set('custentity_firebase_uuid', request.auth.uid);

  console.log(`[NetSuite Verification] Verifying address for ${email} (${companyName || 'No Company'})`);

  try {
    const response = await fetch(url.toString());
    if (!response.ok) {
      const errorText = await response.text();
      console.error('[NetSuite Verification] API Error:', errorText);
      throw new HttpsError("internal", `NetSuite API request failed with status ${response.status}`);
    }

    const data = await response.json() as any;
    console.log('[NetSuite Verification] Response:', JSON.stringify(data));

    return {
      success: true,
      isServiceable: data.isServiceable,
      leadID: data.leadID,
      reason: data.isServiceable ? undefined : 'This address is not serviceable.'
    };
  } catch (error: any) {
    console.error('[NetSuite Verification] Flow Error:', error);
    throw new HttpsError("internal", error.message || "Failed to verify address with NetSuite.");
  }
});

function normalizeFirestoreValue(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val !== "object") return val;

  if ("stringValue" in val) return val.stringValue;
  if ("integerValue" in val) return parseInt(val.integerValue, 10);
  if ("doubleValue" in val) return parseFloat(val.doubleValue);
  if ("booleanValue" in val) return val.booleanValue;
  if ("nullValue" in val) return null;
  if ("arrayValue" in val) {
    const arr = val.arrayValue?.values || [];
    return arr.map((item: any) => normalizeFirestoreValue(item));
  }
  if ("mapValue" in val) {
    const fields = val.mapValue?.fields || {};
    const res: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      res[k] = normalizeFirestoreValue(v);
    }
    return res;
  }

  if (Array.isArray(val)) {
    return val.map(item => normalizeFirestoreValue(item));
  }

  const res: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    res[k] = normalizeFirestoreValue(v);
  }
  return res;
}

function normalizePayload(payload: any): any {
  if (payload && payload.fields) {
    const flat: Record<string, any> = {};
    for (const [key, valueObj] of Object.entries(payload.fields)) {
      flat[key] = normalizeFirestoreValue(valueObj);
    }
    return flat;
  }
  return normalizeFirestoreValue(payload);
}

// Logic: Accounts Provisioning API
const apiApp = express();
apiApp.use(cors({ origin: true }));
apiApp.use(express.json());

apiApp.post("/api/v1/accounts/provision", async (req: express.Request, res: express.Response) => {
  // 1. Security Check
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Provisioning API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    let payload = req.body;

    payload = normalizePayload(payload);

    // Validate required fields
    if (!payload.companyId || !payload.email || payload.customerEmail === undefined) {
      res.status(400).send({ success: false, message: "Missing required fields: companyId, email, customerEmail" });
      return;
    }

    const companyId = String(payload.companyId);
    const userEmail = payload.email;

    // 2. Auth Provisioning
    const randomPassword = crypto.randomBytes(16).toString("hex") + "Aa1!";
    let authUser;

    try {
      authUser = await admin.auth().getUserByEmail(userEmail);
      if (authUser.disabled) {
        await admin.auth().updateUser(authUser.uid, { disabled: false });
        console.log(`[Provisioning API] Re-enabled disabled Auth user for ${userEmail} (${authUser.uid})`);
      }
    } catch (error: any) {
      if (error.code === "auth/user-not-found") {
        authUser = await admin.auth().createUser({
          email: userEmail,
          password: randomPassword,
          displayName: `${payload.first_name || ""} ${payload.last_name || ""}`.trim(),
        });
      } else {
        throw error;
      }
    }

    const uid = authUser.uid;
    const db = getDB();

    // 3. Generate Security Code
    const securityCode = generateActivationToken();
    const expiresAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));

    // 4. Firestore Writes (Batch)
    const batch = db.batch();

    // companies Collection
    const companyRef = db.collection("companies").doc(companyId);
    batch.set(companyRef, {
      status: "active",
      deactivatedAt: admin.firestore.FieldValue.delete(),
      address1: payload.address1 || "",
      city: payload.city || "",
      companyId: companyId,
      companyName: payload.companyName || "",
      customerEmail: payload.customerEmail || "",
      customerEntityId: payload.customerEntityId || "",
      customerPhone: payload.customerPhone || "",
      customerServiceEmail: payload.customerServiceEmail || "",
      extraWeightCharges: payload.extraWeightCharges || "3.50",
        franchisee: payload.franchisee || "",
        franchiseeTerritoryJSON: payload.franchiseeTerritoryJSON || [],
        franchiseeName: payload.franchiseeName || "",
        franchiseeContact: payload.franchiseeContact || "",
        franchiseeEmail: payload.franchiseeEmail || "",
        franchiseeMobile: payload.franchiseeMobile || "",
        accountManagerName: payload.accountManagerName || "",
        accountManagerEmail: payload.accountManagerEmail || "",
        accountManagerMobile: payload.accountManagerMobile || "",
        servicePMPOInternalID: payload.servicePMPOInternalID || "",
        servicePMPORate: payload.servicePMPORate || "",
        serviceTrialInternalID: payload.serviceTrialInternalID || "",
        serviceTrialRate: payload.serviceTrialRate || "",
        state: payload.state || "",
        street: payload.street || "",
        zip: payload.zip || "",
        trial_credits_balance: 5,
      apName: payload.apName || "",
      apAddr1: payload.apAddr1 || "",
      apStreet: payload.apStreet || "",
      apSuburb: payload.apSuburb || "",
      apState: payload.apState || "",
      apPostcode: payload.apPostcode || "",
      apLatitude: payload.apLatitude || "",
      apLongitude: payload.apLongitude || "",
      linkedLPOshippingAddress1: payload.linkedLPOshippingAddress1 || "",
      linkedLPOshippingAddress2: payload.linkedLPOshippingAddress2 || "",
      linkedLPOshippingCity: payload.linkedLPOshippingCity || "",
      linkedLPOshippingStateProvince: payload.linkedLPOshippingStateProvince || "",
      linkedLPOshippingZip: payload.linkedLPOshippingZip || "",
      linkedLPOshippingLat: payload.linkedLPOshippingLat || "",
      linkedLPOshippingLon: payload.linkedLPOshippingLon || "",
    }, { merge: true });

    // users Collection
    const userRef = db.collection("users").doc(uid);
    batch.set(userRef, {
      companyId: companyId,
      customer_id: payload.customer_id || companyId,
      email: userEmail,
      first_name: payload.first_name || "",
      hasCompletedTour: typeof payload.hasCompletedTour === "boolean" ? payload.hasCompletedTour : true,
      last_name: payload.last_name || "",
      mobile: payload.mobile || "",
      parent_id: payload.parent_id || "",
      role: payload.role || "customer",
      uid: uid,
      status: "Pending_Activation"
    }, { merge: true });

    // verification_tokens Collection
    const tokenRef = db.collection("verification_tokens").doc(uid);
    batch.set(tokenRef, {
      uid: uid,
      code: securityCode,
      expiresAt: expiresAt,
      failedAttempts: 0
    });

    await batch.commit();

    res.status(200).send({
      success: true,
      message: "Account provisioned successfully.",
      data: {
        uid: uid,
        companyId: companyId,
        securityCode: securityCode
      }
    });

  } catch (error: any) {
    console.error("Provisioning API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.post("/api/v1/accounts/recreate-code", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Recreate Code API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { email } = req.body;
    if (!email) {
      res.status(400).send({ success: false, message: "Missing required field: email" });
      return;
    }

    let authUser;
    try {
      authUser = await admin.auth().getUserByEmail(email);
    } catch (error: any) {
      if (error.code === "auth/user-not-found") {
        res.status(404).send({ success: false, message: "User not found for the provided email." });
        return;
      }
      throw error;
    }

    const uid = authUser.uid;
    const db = getDB();

    const securityCode = generateActivationToken();
    const expiresAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));

    const tokenRef = db.collection("verification_tokens").doc(uid);
    await tokenRef.set({
      uid: uid,
      code: securityCode,
      expiresAt: expiresAt,
      failedAttempts: 0
    }, { merge: true });

    res.status(200).send({
      success: true,
      message: "Security code recreated successfully.",
      data: {
        uid: uid,
        securityCode: securityCode
      }
    });

  } catch (error: any) {
    console.error("Recreate Code API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.patch("/api/v1/companies/:companyId", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call Companies Update API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    let payload = req.body;

    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required param: companyId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const companyRef = db.collection("companies").doc(String(companyId));

    const doc = await companyRef.get();
    if (!doc.exists) {
      res.status(404).send({ success: false, message: "Company not found" });
      return;
    }

    await companyRef.update(payload);

    res.status(200).send({
      success: true,
      message: "Company updated successfully."
    });

  } catch (error: any) {
    console.error("Companies Update API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/companies/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Exists API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required query parameter: companyId" });
      return;
    }

    const db = getDB();
    const doc = await db.collection("companies").doc(String(companyId)).get();
    res.status(200).send({
      success: true,
      exists: doc.exists
    });
  } catch (error: any) {
    console.error("Company Exists API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/companies/:companyId/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Exists API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId" });
      return;
    }

    const db = getDB();
    const doc = await db.collection("companies").doc(String(companyId)).get();
    res.status(200).send({
      success: true,
      exists: doc.exists
    });
  } catch (error: any) {
    console.error("Company Exists API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/companies/:companyId/customers/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Customers Exists API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId" });
      return;
    }

    const db = getDB();
    const customersSnapshot = await db
      .collection("companies")
      .doc(String(companyId))
      .collection("customers")
      .limit(1)
      .get();

    res.status(200).send({
      success: true,
      hasCustomers: !customersSnapshot.empty
    });
  } catch (error: any) {
    console.error("Company Customers Exists API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/companies/:companyId/customers/:customerId/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Customer ID Exists API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId, customerId } = req.params;
    if (!companyId || !customerId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId or customerId" });
      return;
    }

    const db = getDB();
    const doc = await db
      .collection("companies")
      .doc(String(companyId))
      .collection("customers")
      .doc(String(customerId))
      .get();

    res.status(200).send({
      success: true,
      exists: doc.exists
    });
  } catch (error: any) {
    console.error("Company Customer ID Exists API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.post("/api/v1/companies/:companyId/invoices", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call Company Invoice Creation API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    let payload = req.body;

    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const invoicesRef = db
      .collection("companies")
      .doc(String(companyId))
      .collection("invoices");

    // Use invoiceNum as document ID if provided, otherwise generate a random one
    const docId = payload.invoiceNum ? String(payload.invoiceNum) : invoicesRef.doc().id;
    await invoicesRef.doc(docId).set(payload);

    res.status(200).send({
      success: true,
      message: "Invoice document created successfully.",
      invoiceId: docId
    });
  } catch (error: any) {
    console.error("Company Invoice Creation API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

const handleUpdateInvoice = async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call Company Invoice Update API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId, invoiceId } = req.params;
    let payload = req.body;

    if (!companyId || !invoiceId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId or invoiceId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const invoiceRef = db
      .collection("companies")
      .doc(String(companyId))
      .collection("invoices")
      .doc(String(invoiceId));

    const invoiceDoc = await invoiceRef.get();
    if (!invoiceDoc.exists) {
      res.status(404).send({
        success: false,
        message: `Invoice with ID ${invoiceId} not found.`
      });
      return;
    }

    await invoiceRef.set(payload, { merge: true });

    res.status(200).send({
      success: true,
      message: "Invoice document updated successfully.",
      invoiceId: String(invoiceId)
    });
  } catch (error: any) {
    console.error("Company Invoice Update API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
};

apiApp.put("/api/v1/companies/:companyId/invoices/:invoiceId", handleUpdateInvoice);
apiApp.patch("/api/v1/companies/:companyId/invoices/:invoiceId", handleUpdateInvoice);

apiApp.get("/api/v1/companies/:companyId/invoices/:invoiceId/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call Invoice ID Exists API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId, invoiceId } = req.params;
    if (!companyId || !invoiceId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId or invoiceId" });
      return;
    }

    const db = getDB();
    const doc = await db
      .collection("companies")
      .doc(String(companyId))
      .collection("invoices")
      .doc(String(invoiceId))
      .get();

    res.status(200).send({
      success: true,
      exists: doc.exists
    });
  } catch (error: any) {
    console.error("Invoice ID Exists API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/companies/:companyId/invoices/exists", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call Invoice Exists Query API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    const invoiceNum = req.query.invoiceNum as string;
    if (!companyId || !invoiceNum) {
      res.status(400).send({ success: false, message: "Missing required query/parameter: companyId or invoiceNum" });
      return;
    }

    const db = getDB();
    const querySnapshot = await db
      .collection("companies")
      .doc(String(companyId))
      .collection("invoices")
      .where("invoiceNum", "==", invoiceNum)
      .limit(1)
      .get();

    res.status(200).send({
      success: true,
      exists: !querySnapshot.empty
    });
  } catch (error: any) {
    console.error("Invoice Exists Query API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.put("/api/v1/companies/:companyId/customers/:customerId", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Customer Creation API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId, customerId } = req.params;
    let payload = req.body;

    if (!companyId || !customerId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId or customerId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const customerRef = db
      .collection("companies")
      .doc(String(companyId))
      .collection("customers")
      .doc(String(customerId));

    await customerRef.set(payload, { merge: true });

    res.status(200).send({
      success: true,
      message: "Customer document created/updated successfully."
    });
  } catch (error: any) {
    console.error("Company Customer Creation API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.post("/api/v1/companies/:companyId/customers", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Customer Auto-Creation API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    let payload = req.body;

    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required parameter: companyId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const customersCollectionRef = db
      .collection("companies")
      .doc(String(companyId))
      .collection("customers");

    const newDocRef = await customersCollectionRef.add(payload);

    res.status(200).send({
      success: true,
      message: "Customer document created successfully.",
      customerId: newDocRef.id
    });
  } catch (error: any) {
    console.error("Company Customer Auto-Creation API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/users/check", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call User Check API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const email = req.query.email as string;
    const uid = req.query.uid as string;

    if (!email && !uid) {
      res.status(400).send({ success: false, message: "Missing required query parameter: email or uid" });
      return;
    }

    const db = getDB();
    let userDoc;

    if (uid) {
      userDoc = await db.collection("users").doc(uid).get();
    } else {
      const userSnapshot = await db.collection("users").where("email", "==", email).limit(1).get();
      if (!userSnapshot.empty) {
        userDoc = userSnapshot.docs[0];
      }
    }

    if (userDoc && userDoc.exists) {
      const userData = userDoc.data();
      res.status(200).send({
        success: true,
        exists: true,
        uid: userDoc.id,
        email: userData?.email || "",
        companyId: userData?.companyId || "",
        role: userData?.role || ""
      });
    } else {
      res.status(200).send({
        success: true,
        exists: false
      });
    }
  } catch (error: any) {
    console.error("User Check API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.put("/api/v1/companies/:companyId", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== netsuiteApiKey.value()) {
    console.warn("Unauthorized attempt to call Company Upsert API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    let payload = req.body;

    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required param: companyId" });
      return;
    }

    payload = normalizePayload(payload);

    if (!payload || Object.keys(payload).length === 0) {
      res.status(400).send({ success: false, message: "Empty payload provided" });
      return;
    }

    const db = getDB();
    const companyRef = db.collection("companies").doc(String(companyId));

    await companyRef.set(payload, { merge: true });

    res.status(200).send({
      success: true,
      message: "Company upserted successfully."
    });

  } catch (error: any) {
    console.error("Company Upsert API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.post("/api/v1/companies/:companyId/scheduled-jobs", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || providedKey !== prospectplusApiKey.value()) {
    console.warn("Unauthorized attempt to call Scheduled Jobs API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { companyId } = req.params;
    if (!companyId) {
      res.status(400).send({ success: false, message: "Missing required param: companyId" });
      return;
    }

    const db = getDB();
    const companyRef = db.collection("companies").doc(String(companyId));
    const companyDoc = await companyRef.get();
    let companyData: any = {};

    if (companyDoc.exists) {
      companyData = companyDoc.data() || {};
    } else if (req.body.customer) {
      companyData = {
        companyName: req.body.customer.company || '',
        address: req.body.customer.address || '',
        suburb: req.body.customer.suburb || '',
        state: req.body.customer.state || '',
        postcode: req.body.customer.postcode || '',
        email: req.body.customer.email || '',
        phone: req.body.customer.phone || '',
        franchisee: req.body.parentId || '',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      };
      await companyRef.set(companyData, { merge: true });
    }

    const parentId = String(req.body.parentId || companyData.franchisee || "");
    let lpoData: any = {};
    if (parentId) {
      let lpoDoc = await db.collection("lpo").doc(parentId).get();
      if (!lpoDoc.exists) {
        lpoDoc = await db.collection("companies").doc(parentId).get();
      }
      if (!lpoDoc.exists) {
        const lpoQuery = await db.collection("lpo").where("name", "==", parentId).limit(1).get();
        if (!lpoQuery.empty) {
          lpoDoc = lpoQuery.docs[0];
        }
      }
      if (lpoDoc.exists) {
        lpoData = lpoDoc.data() || {};
      } else {
        lpoData = {
          name: parentId,
          address: req.body.customer?.address || '',
          city: req.body.customer?.suburb || '',
          state: req.body.customer?.state || 'NSW',
          zip: req.body.customer?.postcode || ''
        };
      }
    }

    const { startDate, frequency, service, customer, preferredTime, billing, recipient, auspostContact } = req.body;
    if (!startDate || !frequency || !Array.isArray(frequency) || !service || !customer) {
      res.status(400).send({ success: false, message: "Missing required fields. Required: startDate, frequency (array), service, customer." });
      return;
    }

    if (!customer.company || !customer.address || !customer.suburb || !customer.state || !customer.postcode || !customer.email || !customer.phone) {
      res.status(400).send({ success: false, message: "Missing required customer fields (company, address, suburb, state, postcode, email, phone)." });
      return;
    }

    const rawParentLat = lpoData.latitude ?? lpoData.coordinates?.lat;
    const rawParentLng = lpoData.longitude ?? lpoData.coordinates?.lng;

    const parentLoc: any = {
      name: lpoData.name || parentId || 'MailPlus Franchisee',
      address: lpoData.address1 || lpoData.address || '',
      suburb: lpoData.city || lpoData.location || lpoData.suburb || '',
      state: lpoData.state || 'NSW',
      postcode: lpoData.zip || lpoData.postcode || ''
    };
    if (rawParentLat && !isNaN(parseFloat(rawParentLat))) parentLoc.lat = parseFloat(rawParentLat);
    if (rawParentLng && !isNaN(parseFloat(rawParentLng))) parentLoc.lng = parseFloat(rawParentLng);

    const customerLoc: any = {
      name: customer.company,
      address: customer.address,
      suburb: customer.suburb,
      state: customer.state,
      postcode: customer.postcode
    };
    if (customer.coordinates?.lat && !isNaN(parseFloat(customer.coordinates.lat))) customerLoc.lat = parseFloat(customer.coordinates.lat);
    if (customer.coordinates?.lng && !isNaN(parseFloat(customer.coordinates.lng))) customerLoc.lng = parseFloat(customer.coordinates.lng);

    const createStop = (type: string, label: string, loc: any, sequence: number) => {
      const stop: any = {
        type,
        label,
        locationName: loc.name || '',
        address: loc.address || '',
        suburb: loc.suburb || '',
        state: loc.state || '',
        postcode: loc.postcode || '',
        sequence,
        status: 'pending',
        appJobId: null
      };
      if (typeof loc.lat === 'number' && !isNaN(loc.lat)) stop.lat = loc.lat;
      if (typeof loc.lng === 'number' && !isNaN(loc.lng)) stop.lng = loc.lng;
      return stop;
    };

    const normService = (service || '').toLowerCase().trim();
    const isAMPO = normService.includes('ampo') || normService === 'lpo-to-site' || normService === 'australia post-to-site' || normService === 'post office-to-im';
    const isPMPO = normService.includes('pmpo') || normService === 'site-to-lpo' || normService === 'site-to-australia post' || normService === 'outgoing mail lodgement';
    const isRoundTrip = normService === 'round-trip' || normService === 'roundtrip';
    const isH2H = normService === 'h2h' || normService === 'im-to-site' || normService === 'im to site';
    const isH2H2 = normService === 'h2h 2' || normService === 'h2h2' || normService === 'site-to-im' || normService === 'site to im';

    const stops: any[] = [];
    if (isH2H) {
      // IM-to-Site: Pickup at Parent (IM), Deliver to Subcustomer (Site)
      stops.push(
        createStop('pickup', 'Pickup Parent', parentLoc, 1),
        createStop('delivery', 'Delivery Site', customerLoc, 2)
      );
    } else if (isH2H2 || isPMPO) {
      // Site-to-IM / PMPO: Pickup at Subcustomer (Site), Deliver to Parent Company (IM)
      stops.push(
        createStop('pickup', 'Pickup Site', customerLoc, 1),
        createStop('delivery', 'Delivery Parent', parentLoc, 2)
      );
    } else if (isAMPO) {
      const partnerLocName = (customer as any).billingPartnerLocation || (customer as any).billingAddresses?.[0]?.partnerLocation;
      const poBoxLoc: any = {
        name: (partnerLocName && String(partnerLocName).trim()) ? String(partnerLocName).trim() : `${customer.company} - PO Box`,
        address: customer.billingAddress1 || customer.billingStreet || '',
        suburb: customer.billingCity || '',
        state: customer.billingState || '',
        postcode: customer.billingZip || ''
      };
      if (customer.billingLatitude && !isNaN(parseFloat(customer.billingLatitude))) poBoxLoc.lat = parseFloat(customer.billingLatitude);
      if (customer.billingLongitude && !isNaN(parseFloat(customer.billingLongitude))) poBoxLoc.lng = parseFloat(customer.billingLongitude);

      stops.push(
        createStop('pickup', 'Pickup PO Box', poBoxLoc, 1),
        createStop('delivery', 'Delivery Parent', parentLoc, 2)
      );
    } else if (isRoundTrip) {
      stops.push(
        createStop('pickup', 'Pickup Parent', parentLoc, 1),
        createStop('delivery', 'Delivery Site', customerLoc, 2),
        createStop('pickup', 'Pickup Site', customerLoc, 3),
        createStop('delivery', 'Delivery Parent', parentLoc, 4)
      );
    } else {
      stops.push(
        createStop('pickup', 'Pickup Site', customerLoc, 1),
        createStop('delivery', 'Delivery Parent', parentLoc, 2)
      );
    }

    let serviceInternalId = '';
    let serviceRate = '';
    const trialBalance = companyData ? companyData.trial_credits_balance : 0;
    const isTrial = typeof trialBalance === 'number' && trialBalance > 0;
    if (service === 'lpo-to-site' || service === 'australia post-to-site') {
      serviceInternalId = companyData?.serviceAMPOInternalID || companyData?.lpoServiceAMPOInternalID || '';
      serviceRate = companyData?.serviceAMPORate || companyData?.lpoServiceAMPORate || '15';
    } else if (service === 'site-to-lpo' || service === 'site-to-australia post') {
      serviceInternalId = (isTrial && companyData?.serviceTrialInternalID)
        ? companyData.serviceTrialInternalID
        : (companyData?.servicePMPOInternalID || companyData?.lpoServicePMPOInternalID || '');
      serviceRate = companyData?.servicePMPORate || companyData?.lpoServicePMPORate || '15';
    }

    let finalScheduledService = service;
    const isCustomerRole = req.body.userRole === 'customer' || req.body.role === 'customer' || req.body.user_role === 'customer' || true;
    if (isCustomerRole) {
      if (finalScheduledService === 'site-to-lpo') {
        finalScheduledService = 'site-to-australia post';
      } else if (finalScheduledService === 'lpo-to-site') {
        finalScheduledService = 'australia post-to-site';
      }
    }

    const isAusPostService = isPMPO || isAMPO || finalScheduledService.includes('australia post') || finalScheduledService.includes('lpo');

    let effectiveAuspostContact = auspostContact || null;
    if (!effectiveAuspostContact && isAusPostService) {
      effectiveAuspostContact = {
        firstName: recipient?.firstName || 'Australia',
        lastName: recipient?.lastName || 'Post',
        phone: recipient?.phone || '13 13 18',
        email: recipient?.email || 'no-reply@auspost.com.au'
      };
    }

    let effectiveRecipient = recipient || null;
    if (!effectiveRecipient && isAusPostService) {
      effectiveRecipient = {
        company: 'Australia Post',
        address: parentLoc?.address || customerLoc?.address || '',
        suburb: parentLoc?.suburb || customerLoc?.suburb || '',
        state: parentLoc?.state || customerLoc?.state || 'NSW',
        postcode: parentLoc?.postcode || customerLoc?.postcode || '',
        firstName: 'Australia',
        lastName: 'Post',
        phone: '13 13 18',
        email: 'no-reply@auspost.com.au',
        coordinates: null
      };
    }

    const newScheduledJob = {
      customer_id: companyId,
      parent_id: parentId || "",
      status: 'scheduled',
      recurrenceStatus: 'active',
      skippedDates: [],
      frequency,
      preferredTime: preferredTime || null,
      billing: billing || 'credit',
      date: startDate,
      jobType: 'scheduled',
      userRole: req.body.userRole || req.body.role || req.body.user_role || 'customer',
      service: finalScheduledService,
      is_free_job: isTrial,
      customer: {
        company: customer.company,
        address: customer.address,
        suburb: customer.suburb,
        state: customer.state,
        postcode: customer.postcode,
        email: customer.email,
        phone: customer.phone,
        firstName: customer.firstName || '',
        lastName: customer.lastName || '',
        coordinates: customer.coordinates || null
      },
      recipient: effectiveRecipient,
      auspostContact: effectiveAuspostContact,
      stops,
      serviceInternalId: req.body.serviceInternalId || serviceInternalId || null,
      serviceRate: req.body.serviceRate || serviceRate || null,
      createdAt: admin.firestore.Timestamp.now(),
      originalRequestId: req.body.originalRequestId || null,
      operatorNetSuiteId: null,
      operatorName: null,
      operatorEmail: null,
      operatorPhone: null
    };

    // Check if an existing scheduled_jobs document already exists for this company and service type
    const custIdOptions = [String(companyId)];
    if (!isNaN(Number(companyId))) custIdOptions.push(Number(companyId) as any);

    const existingSchedSnap = await db.collection("scheduled_jobs")
      .where("customer_id", "in", custIdOptions)
      .get();

    let docRef: admin.firestore.DocumentReference;
    let isExisting = false;

    let existingDoc: admin.firestore.QueryDocumentSnapshot | null = null;
    if (!existingSchedSnap.empty) {
      existingDoc = existingSchedSnap.docs.find(d => {
        const docService = (d.data().service || '').toLowerCase();
        const docIsPMPO = docService === 'pmpo' || docService === 'site-to-lpo' || docService === 'site-to-australia post';
        const docIsAMPO = docService === 'ampo' || docService === 'lpo-to-site' || docService === 'australia post-to-site';
        if (isPMPO && docIsPMPO) return true;
        if (isAMPO && docIsAMPO) return true;
        return docService === normService;
      }) || null;
    }

    if (existingDoc) {
      docRef = existingDoc.ref;
      isExisting = true;
      const updatedData = {
        ...newScheduledJob,
        createdAt: existingDoc.data()?.createdAt || admin.firestore.Timestamp.now(),
        updatedAt: admin.firestore.Timestamp.now()
      };
      await docRef.set(updatedData, { merge: true });
    } else {
      docRef = await db.collection("scheduled_jobs").add(newScheduledJob);
    }

    // If starting today or in the past, and today matches the frequency schedule, create immediate job instance for today
    const sydneyTimeFormatter = new Intl.DateTimeFormat('en-AU', {
      timeZone: 'Australia/Sydney',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short'
    });
    const parts = sydneyTimeFormatter.formatToParts(new Date());
    let year = '', month = '', day = '', todayDayName = '';
    for (const part of parts) {
      if (part.type === 'year') year = part.value;
      if (part.type === 'month') month = part.value;
      if (part.type === 'day') day = part.value;
      if (part.type === 'weekday') todayDayName = part.value;
    }
    todayDayName = todayDayName.substring(0, 3);
    const todayStr = `${year}-${month}-${day}`;

    let immediateInstanceId: string | null = null;
    if (startDate <= todayStr && Array.isArray(frequency) && frequency.includes(todayDayName)) {
      const immediateJob = {
        ...newScheduledJob,
        jobType: 'scheduled_instance',
        scheduledJobId: docRef.id,
        date: todayStr,
        status: 'scheduled',
        syncedWithNetSuite: false,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      };
      const jobInstanceRef = await db.collection("jobs").add(immediateJob);
      immediateInstanceId = jobInstanceRef.id;
    }

    res.status(isExisting ? 200 : 201).send({
      success: true,
      message: isExisting ? "Scheduled job updated successfully." : "Scheduled job created successfully.",
      data: {
        id: docRef.id,
        isUpdated: isExisting,
        ...(immediateInstanceId ? { immediateInstanceId } : {})
      }
    });

  } catch (error: any) {
    console.error("Scheduled Jobs Creation API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

// Logic: resendActivationCode (Public)
export const resendActivationCode = onCall({ invoker: "public", secrets: [prospectplusApiKey] }, async (request) => {
  const { uid } = request.data;
  if (!uid) {
    throw new HttpsError("invalid-argument", "Missing required fields.");
  }

  const db = getDB();

  try {
    const userDoc = await db.collection("users").doc(uid).get();
    if (!userDoc.exists) {
      throw new HttpsError("not-found", "User not found.");
    }
    
    if (userDoc.data()?.status === "Active") {
      throw new HttpsError("failed-precondition", "User is already active.");
    }
    
    const email = userDoc.data()?.email;
    if (!email) {
      throw new HttpsError("failed-precondition", "User has no email associated.");
    }

    const securityCode = generateActivationToken();
    const expiresAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));

    const tokenRef = db.collection("verification_tokens").doc(uid);
    await tokenRef.set({
      uid: uid,
      code: securityCode,
      expiresAt: expiresAt,
      failedAttempts: 0
    }, { merge: true });

    const localMilePlusAuthLink = `https://localmile.plus/activate/${uid}`;
    let contactFirstName = userDoc.data()?.firstName || "Valued Customer";

    const response = await fetch('https://prospectplus.com.au/api/localmile/resend-auth', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        contactEmail: email,
        contactFirstName,
        securityCode,
        localMilePlusAuthLink
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`ProspectPlus API failed with status ${response.status}: ${errText}`);
    }

    const data = await response.json() as any;
    if (!data.success) {
      throw new Error(data.message || 'Unknown error from ProspectPlus API');
    }

    return { success: true };
  } catch (error: any) {
    console.error("Error resending activation code:", error);
    throw new HttpsError("internal", error.message);
  }
});

export const activateAccount = onCall({ invoker: "public" }, async (request) => {
  const { uid, code, newPassword } = request.data ?? {};

  if (
    typeof uid !== "string" ||
    !uid.trim() ||
    uid.includes("/") ||
    typeof code !== "string" ||
    !code.trim() ||
    typeof newPassword !== "string" ||
    newPassword.length < 6
  ) {
    throw new HttpsError("invalid-argument", "Missing or invalid required fields.");
  }

  const normalizedCode = code.trim();
  const db = getDB();
  const tokenRef = db.collection("verification_tokens").doc(uid);

  type TokenVerificationResult =
    | { status: "not-found" }
    | { status: "expired" }
    | { status: "locked" }
    | { status: "invalid" }
    | { status: "valid" };

  const verificationResult = await db.runTransaction<TokenVerificationResult>(async (tx) => {
    const tokenDoc = await tx.get(tokenRef);
    if (!tokenDoc.exists) {
      return { status: "not-found" };
    }

    const tokenData = tokenDoc.data();
    const expiresAt = tokenData?.expiresAt;
    if (!expiresAt || typeof expiresAt.toDate !== "function" || expiresAt.toDate() < new Date()) {
      tx.delete(tokenRef);
      return { status: "expired" };
    }

    if (!safeTokenEquals(tokenData?.code, normalizedCode)) {
      const currentAttempts = typeof tokenData?.failedAttempts === "number" ? tokenData.failedAttempts : 0;
      const nextAttempts = currentAttempts + 1;
      if (nextAttempts >= MAX_ACTIVATION_ATTEMPTS) {
        tx.delete(tokenRef);
        return { status: "locked" };
      }
      tx.update(tokenRef, { failedAttempts: nextAttempts });
      return { status: "invalid" };
    }

    // Consume token atomically on successful verification
    tx.delete(tokenRef);
    return { status: "valid" };
  });

  if (verificationResult.status === "not-found") {
    throw new HttpsError("not-found", "Invalid or expired activation link.");
  }
  if (verificationResult.status === "expired") {
    throw new HttpsError("deadline-exceeded", "Activation code has expired. Please request a new one.");
  }
  if (verificationResult.status === "locked") {
    throw new HttpsError("resource-exhausted", "Too many failed activation attempts. Please request a new activation code.");
  }
  if (verificationResult.status === "invalid") {
    throw new HttpsError("permission-denied", "Invalid activation code.");
  }

  try {
    // 1. Update password AND re-enable Firebase Auth user if disabled
    await admin.auth().updateUser(uid, { password: newPassword, disabled: false });

    // 2. Mark user active
    await db.collection("users").doc(uid).update({ status: "Active" });

    // 3. Update company status in Firestore from 'cancelled' to 'active'
    const userDoc = await db.collection("users").doc(uid).get();
    if (userDoc.exists) {
      const companyId = userDoc.data()?.companyId || userDoc.data()?.customer_id;
      if (companyId) {
        const companyRef = db.collection("companies").doc(String(companyId));
        const companyDoc = await companyRef.get();
        if (companyDoc.exists) {
          await companyRef.update({
            status: "active",
            deactivatedAt: admin.firestore.FieldValue.delete()
          });
          console.log(`[activateAccount] Re-enabled company ${companyId} status to 'active'`);
        }
      }
    }

    // 4. Generate custom token for auto-login
    const customToken = await admin.auth().createCustomToken(uid);

    return { success: true, customToken };
  } catch (error: any) {
    console.error("Account Activation Error:", error);
    throw new HttpsError("internal", error.message);
  }
});

apiApp.get("/api/v1/jobs", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call GET Jobs API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const dateSubmitted = req.query.date as string;
    if (!dateSubmitted) {
      res.status(400).send({ success: false, message: "Missing required query param: date (YYYY-MM-DD)" });
      return;
    }

    const db = getDB();
    const jobsSnapshot = await db.collection("jobs").where("date", "==", dateSubmitted).get();

    const jobs: any[] = [];
    jobsSnapshot.forEach(doc => {
      const data = doc.data();
      if (data.syncedWithNetSuite == null || data.syncedWithNetSuite === false) {
        jobs.push({ id: doc.id, ...data });
      }
    });

    res.status(200).send({
      success: true,
      data: jobs
    });
  } catch (error: any) {
    console.error("GET Jobs API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

apiApp.get("/api/v1/jobs/:id", async (req: express.Request, res: express.Response) => {
  const providedKey = req.headers["x-api-key"] || req.query.api_key;
  if (!providedKey || (providedKey !== netsuiteApiKey.value() && providedKey !== prospectplusApiKey.value())) {
    console.warn("Unauthorized attempt to call GET Job by ID API");
    res.status(401).send({ success: false, message: "Unauthorized. Please provide a valid X-API-KEY." });
    return;
  }

  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).send({ success: false, message: "Missing required param: id" });
      return;
    }

    const db = getDB();
    const jobDoc = await db.collection("jobs").doc(String(id)).get();

    if (!jobDoc.exists) {
      res.status(404).send({ success: false, message: `Job with ID ${id} not found` });
      return;
    }

    res.status(200).send({
      success: true,
      data: { id: jobDoc.id, ...jobDoc.data() }
    });
  } catch (error: any) {
    console.error("GET Job by ID API Error:", error);
    res.status(500).send({ success: false, message: error.message });
  }
});

export const api = onRequest({ secrets: [netsuiteApiKey, prospectplusApiKey], cors: true }, apiApp);

// Admin Callable Function: Recreate Security Code
export const adminRecreateSecurityCode = onCall({ invoker: "public" }, async (request) => {
  const { email } = request.data;
  if (!email) {
    throw new HttpsError("invalid-argument", "Missing email.");
  }

  if (!request.auth || !request.auth.token.email) {
    throw new HttpsError("unauthenticated", "You must be authenticated.");
  }

  // Verify superadmin
  const callerUser = await admin.auth().getUser(request.auth.uid);
  const callerRole = callerUser.customClaims?.role;
  if (callerRole !== "superadmin" && request.auth.token.email !== "ankith.ravindran@mailplus.com.au") {
    throw new HttpsError("permission-denied", "Only superadmins can recreate security codes.");
  }

  try {
    const authUser = await admin.auth().getUserByEmail(email);
    const uid = authUser.uid;
    const db = getDB();

    const securityCode = generateActivationToken();
    const expiresAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + 24 * 60 * 60 * 1000));

    const tokenRef = db.collection("verification_tokens").doc(uid);
    await tokenRef.set({
      uid: uid,
      code: securityCode,
      expiresAt: expiresAt,
      failedAttempts: 0
    }, { merge: true });

    return { success: true, securityCode, uid };
  } catch (error: any) {
    console.error("Error recreating security code:", error);
    throw new HttpsError("internal", error.message);
  }
});

// Admin Callable Function: Resend Auth Email
export const adminResendAuthEmail = onCall({ invoker: "public", secrets: [prospectplusApiKey] }, async (request) => {
  const { email } = request.data;
  if (!email) {
    throw new HttpsError("invalid-argument", "Missing email.");
  }

  if (!request.auth || !request.auth.token.email) {
    throw new HttpsError("unauthenticated", "You must be authenticated.");
  }

  // Verify superadmin
  const callerUser = await admin.auth().getUser(request.auth.uid);
  const callerRole = callerUser.customClaims?.role;
  if (callerRole !== "superadmin" && request.auth.token.email !== "ankith.ravindran@mailplus.com.au") {
    throw new HttpsError("permission-denied", "Only superadmins can resend auth emails.");
  }

  try {
    const authUser = await admin.auth().getUserByEmail(email);
    const uid = authUser.uid;
    const db = getDB();

    const tokenDoc = await db.collection("verification_tokens").doc(uid).get();
    if (!tokenDoc.exists) {
      throw new Error("No active verification token found for this user.");
    }
    const securityCode = tokenDoc.data()?.code;
    const localMilePlusAuthLink = `https://localmile.plus/activate/${uid}`;

    // Get user details to get customerName
    const userDoc = await db.collection("users").doc(uid).get();
    let contactFirstName = "Valued Customer";
    if (userDoc.exists) {
      contactFirstName = userDoc.data()?.firstName || "Valued Customer";
    }

    const response = await fetch('https://prospectplus.com.au/api/localmile/resend-auth', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': prospectplusApiKey.value()
      },
      body: JSON.stringify({
        contactEmail: email,
        contactFirstName,
        securityCode,
        localMilePlusAuthLink
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`ProspectPlus API failed with status ${response.status}: ${errText}`);
    }

    const data = await response.json() as any;
    if (!data.success) {
      throw new Error(data.message || 'Unknown error from ProspectPlus API');
    }

    return { success: true };
  } catch (error: any) {
    console.error("Error resending auth email:", error);
    throw new HttpsError("internal", error.message);
  }
});

// Logic: sendProspectPlusMessage
export const sendProspectPlusMessage = onCall({
  invoker: "public",
  secrets: [prospectplusApiKey],
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "The function must be called while authenticated.");
  }

  const { toEmail, toPhone, subject, html, smsMessage, leadId, author, jobId } = request.data;

  const results: { email?: any; sms?: any } = {};

  if (toEmail) {
    try {
      console.log(`[sendProspectPlusMessage] Sending email to ${toEmail} for leadId ${leadId}...`);
      const response = await fetch('https://prospectplus.com.au/api/integrations/netsuite/send-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': prospectplusApiKey.value()
        },
        body: JSON.stringify({
          to: toEmail,
          subject: subject || 'Message from LocalMile.Plus',
          html: html || '',
          from: 'localmile@mailplus.com.au',
          metadata: {
            customerId: leadId || ''
          }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error(`[sendProspectPlusMessage] Email failed with status ${response.status}:`, errText);
        results.email = { success: false, status: response.status, error: errText };
      } else {
        const data = await response.json() as any;
        console.log(`[sendProspectPlusMessage] Email sent successfully:`, data);
        results.email = { success: true, data };
        
        // Log to communications
        await logCommunication({
          from: "localmile@mailplus.com.au",
          to: toEmail,
          subject: subject || 'Message from LocalMile.Plus',
          body: html || '',
          type: 'sent',
          metadata: {
            customerId: leadId || '',
            jobId: jobId || ''
          }
        });
      }
    } catch (error: any) {
      console.error("[sendProspectPlusMessage] Email sending error:", error);
      results.email = { success: false, error: error.message };
    }
  }

  if (toPhone && smsMessage) {
    try {
      console.log(`[sendProspectPlusMessage] Sending SMS to ${toPhone} for leadId ${leadId}...`);
      const response = await fetch('https://prospectplus.com.au/api/campaigns/send-custom-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': prospectplusApiKey.value()
        },
        body: JSON.stringify({
          to: toPhone,
          message: smsMessage,
          leadId: leadId || '',
          author: author || 'LocalMile'
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error(`[sendProspectPlusMessage] SMS failed with status ${response.status}:`, errText);
        results.sms = { success: false, status: response.status, error: errText };
      } else {
        const data = await response.json() as any;
        console.log(`[sendProspectPlusMessage] SMS sent successfully:`, data);
        results.sms = { success: true, data };

        // Log to communications if we didn't send email (or as a separate log)
        if (!toEmail) {
          await logCommunication({
            from: "localmile@mailplus.com.au",
            to: toPhone,
            subject: `SMS to ${toPhone}`,
            body: smsMessage,
            type: 'sent',
            metadata: {
              customerId: leadId || '',
              jobId: jobId || ''
            }
          });
        }
      }
    } catch (error: any) {
      console.error("[sendProspectPlusMessage] SMS sending error:", error);
      results.sms = { success: false, error: error.message };
    }
  }

  return { success: true, results };
});

export const deactivateExternalUserAccount = onRequest({
  invoker: "public",
  secrets: [prospectplusApiKey],
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Content-Type, x-api-key");
  
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ success: false, message: "Method Not Allowed" });
    return;
  }

  const apiKey = req.headers["x-api-key"];
  let isSecretValid = false;
  try {
    const expectedKey = prospectplusApiKey.value();
    if (typeof apiKey === "string" && apiKey.length > 0 && expectedKey) {
      const providedBuf = Buffer.from(apiKey, "utf8");
      const expectedBuf = Buffer.from(expectedKey, "utf8");
      isSecretValid =
        providedBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(providedBuf, expectedBuf);
    }
  } catch (e) {}

  if (!isSecretValid) {
    res.status(401).json({ success: false, message: "Unauthorized" });
    return;
  }

  const { email, customer_id, leadId } = req.body || {};
  const targetLeadId = customer_id || leadId;

  if (!email && !targetLeadId) {
    res.status(400).json({ success: false, message: "Missing required parameter: email or customer_id" });
    return;
  }

  try {
    const db = getDB();

    // 1. Disable user in Firebase Auth if email is provided
    if (email) {
      try {
        const userRecord = await admin.auth().getUserByEmail(email);
        await admin.auth().updateUser(userRecord.uid, { disabled: true });
        console.log(`[deactivateExternalUserAccount] Disabled Firebase Auth user for ${email} (${userRecord.uid})`);
      } catch (authErr) {
        console.warn(`[deactivateExternalUserAccount] User not found in Firebase Auth for email: ${email}`);
      }
    }

    // 2. Mark company / customer status as 'cancelled' in Firestore
    if (targetLeadId) {
      await db.collection("companies").doc(String(targetLeadId)).set({
        status: "cancelled",
        deactivatedAt: new Date().toISOString(),
      }, { merge: true });
      console.log(`[deactivateExternalUserAccount] Updated company status to cancelled for customer_id: ${targetLeadId}`);

      // Clean up all scheduled jobs, pending requests, and future jobs for this deactivated company
      await cleanupJobsAndSchedulesForCancelledCompany(db, String(targetLeadId), "LocalMile account deactivated");
    }

    res.status(200).json({
      success: true,
      message: `Successfully deactivated LocalMile account for ${email || targetLeadId}`,
    });
  } catch (error: any) {
    console.error("[deactivateExternalUserAccount] Error:", error);
    res.status(500).json({ success: false, message: error.message || "Internal Server Error" });
  }
});

export const getCompanyStatus = onCall({ invoker: "public" }, async (request) => {
  const companyId = request.data?.companyId || request.data?.customerId;
  if (!companyId) {
    throw new HttpsError("invalid-argument", "Missing required field: companyId");
  }

  const db = getDB();

  let prospectDb: admin.firestore.Firestore;
  try {
    prospectDb = admin.app("prospectplus").firestore();
  } catch {
    prospectDb = admin.initializeApp({
      projectId: "mailplus-outbound-leads-crm"
    }, "prospectplus").firestore();
  }

  let status: string | null = null;
  let customerStatus: string | null = null;
  let foundInCollection: string | null = null;

  try {
    // 1. Check leads collection in ProspectPlus DB (mailplus-outbound-leads-crm)
    const leadDoc = await prospectDb.collection("leads").doc(String(companyId)).get();
    if (leadDoc.exists) {
      const data = leadDoc.data();
      customerStatus = data?.customerStatus || data?.status || null;
      status = data?.status || data?.customerStatus || null;
      foundInCollection = "leads";
    }

    // 2. Check companies collection in ProspectPlus DB
    const compDoc = await prospectDb.collection("companies").doc(String(companyId)).get();
    if (compDoc.exists) {
      const data = compDoc.data();
      if (!status) status = data?.status || data?.customerStatus || null;
      if (!customerStatus) customerStatus = data?.customerStatus || data?.status || null;
      foundInCollection = foundInCollection ? `${foundInCollection},companies` : "companies";
    }

    const fetchedStatus = customerStatus || status || null;

    // 3. Sync to LocalMile Firestore companies collection
    if (fetchedStatus) {
      await db.collection("companies").doc(String(companyId)).set({
        status: fetchedStatus,
        customerStatus: fetchedStatus,
        prospectStatusSyncedAt: new Date().toISOString()
      }, { merge: true });
    }

    const effectiveStatus = (fetchedStatus || "").toString().toLowerCase().trim();
    const isWonOrSigned = effectiveStatus === "won" || effectiveStatus === "signed" || effectiveStatus === "active";

    return {
      success: true,
      companyId,
      status: fetchedStatus,
      customerStatus: fetchedStatus,
      isWonOrSigned,
      foundInCollection
    };
  } catch (error: any) {
    console.error("[getCompanyStatus] Error querying ProspectPlus DB:", error);
    throw new HttpsError("internal", error.message || "Failed to fetch status from ProspectPlus DB.");
  }
});

// Logic: onProofUploadAccessGranted (Email franchisee/operator with access steps + CC mailplusit@mailplus.com.au)
export const onProofUploadAccessGranted = onDocumentCreated({
  document: "companies/{companyId}/proof_upload_access/{emailId}",
  database: "(default)",
  secrets: [gmailAppPassword, prospectplusApiKey],
}, async (event) => {
  const snapshot = event.data;
  const { companyId, emailId } = event.params;

  if (!snapshot) return;
  const data = snapshot.data();
  if (!data || data.active !== true) return;

  const recipientEmail = (data.email || emailId || "").toString().trim();
  if (!recipientEmail) {
    console.warn(`[onProofUploadAccessGranted] Missing email for ${companyId}/${emailId}`);
    return;
  }

  const db = getDB();
  const recipientName = data.label ? data.label.toString().trim() : "Partner";

  // Ensure the operator has a Firebase Auth account & user profile so they can sign in / reset password
  try {
    await admin.auth().getUserByEmail(recipientEmail);
  } catch (lookupErr: any) {
    if (lookupErr?.code === "auth/user-not-found") {
      try {
        const createdUser = await admin.auth().createUser({
          email: recipientEmail,
          displayName: recipientName,
          emailVerified: true,
        });
        await db.collection("users").doc(createdUser.uid).set({
          email: recipientEmail,
          name: recipientName,
          role: "operator",
          parent_id: companyId,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        console.log(`[onProofUploadAccessGranted] Created Firebase Auth account for ${recipientEmail} (${createdUser.uid})`);
      } catch (createErr) {
        console.error(`[onProofUploadAccessGranted] Failed to create Auth account for ${recipientEmail}:`, createErr);
      }
    } else {
      console.warn(`[onProofUploadAccessGranted] Auth lookup failed for ${recipientEmail}:`, lookupErr);
    }
  }

  let companyName = "LocalMile Partner";
  try {
    const companyDoc = await db.collection("companies").doc(companyId).get();
    if (companyDoc.exists) {
      const cData = companyDoc.data();
      companyName = (cData?.companyName || cData?.name || companyName).toString();
    }
  } catch (err) {
    console.warn(`[onProofUploadAccessGranted] Could not fetch company name for ${companyId}:`, err);
  }

  const baseUrl = resolveAllowedOrigin(data.origin);
  const signInUrl = `${baseUrl}/operator/signin`;
  const subject = `Proof Upload Access Granted — ${companyName}`;
  const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
      </head>
      <body style="margin:0; padding:0; background-color:#d0dfcd; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color:#1A3D33;">
        <div style="max-width:600px; margin:28px auto; background:#ffffff; border-radius:14px; overflow:hidden; box-shadow:0 6px 24px rgba(26,61,51,0.08);">
          <div style="background:#095c7b; padding:24px 28px; color:#ffffff;">
            <h1 style="margin:0; font-size:20px; font-weight:700;">Proof Upload Access Granted</h1>
            <p style="margin:6px 0 0; font-size:14px; opacity:0.9;">${companyName}</p>
          </div>
          <div style="padding:26px 28px; line-height:1.6; font-size:14px;">
            <p style="margin-top:0;">Hi ${recipientName},</p>
            <p>You have been granted access to upload <strong>Proof of Delivery</strong> and <strong>Proof of Excess Weight</strong> images for <strong>${companyName}</strong>.</p>

            <div style="background:#f7faf7; border:1px solid #d5e2d5; border-radius:10px; padding:16px 18px; margin:18px 0;">
              <p style="margin:0 0 10px; font-weight:700; color:#1A3D33;">How to access and upload proofs:</p>
              <ol style="margin:0; padding-left:20px;">
                <li style="margin-bottom:6px;">Open the Operator Sign-In page: <a href="${signInUrl}" style="color:#095c7b; font-weight:700;">${signInUrl}</a></li>
                <li style="margin-bottom:6px;">Sign in with your email (<strong>${recipientEmail}</strong>) or mobile number and password. If you have not set a password yet, click <strong>Forgot?</strong> on the sign-in page to receive a password setup/reset link.</li>
                <li style="margin-bottom:6px;">Select the <strong>Subcustomer</strong> and <strong>Service</strong>.</li>
                <li style="margin-bottom:6px;">Choose the <strong>Date &amp; Time</strong> and select <strong>Proof of Delivery</strong> or <strong>Proof of Excess Weight</strong> (enter quantity if excess weight).</li>
                <li>Take or choose your proof photos and tap <strong>Submit</strong>.</li>
              </ol>
            </div>

            <div style="text-align:center; margin:24px 0 10px;">
              <a href="${signInUrl}" style="display:inline-block; background:#095c7b; color:#ffffff; text-decoration:none; padding:12px 24px; border-radius:8px; font-weight:700; font-size:14px;">
                Go to Operator Sign In
              </a>
            </div>

            <p style="margin-top:22px; font-size:12px; color:#526b62;">
              Need help? Reply to this email or contact <a href="mailto:mailplusit@mailplus.com.au" style="color:#095c7b;">mailplusit@mailplus.com.au</a>.
            </p>
          </div>
        </div>
      </body>
      </html>
    `;

  // 1. Send via ProspectPlus Email API
  let sentViaApi = false;
  try {
    const sendEmailRes = await fetch("https://prospectplus.com.au/api/integrations/netsuite/send-email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": prospectplusApiKey.value(),
      },
      body: JSON.stringify({
        to: recipientEmail,
        cc: "mailplusit@mailplus.com.au",
        replyTo: "mailplusit@mailplus.com.au",
        from: "localmile@mailplus.com.au",
        subject,
        html: htmlContent,
        metadata: {
          companyId,
          type: "proof_upload_access_granted",
        },
      }),
    });

    if (sendEmailRes.ok) {
      sentViaApi = true;
      console.log(`[onProofUploadAccessGranted] Sent email via ProspectPlus API to ${recipientEmail} (CC: mailplusit@mailplus.com.au)`);
    } else {
      console.error("[onProofUploadAccessGranted] ProspectPlus API send-email failed:", await sendEmailRes.text());
    }
  } catch (apiErr) {
    console.error("[onProofUploadAccessGranted] Error sending email via ProspectPlus API:", apiErr);
  }

  // 2. Fallback to Nodemailer if ProspectPlus API failed
  if (!sentViaApi) {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: "bookings@localmile.plus",
        pass: gmailAppPassword.value(),
      },
    });

    try {
      const info = await transporter.sendMail({
        from: '"LocalMile.Plus" <localmile@mailplus.com.au>',
        to: recipientEmail,
        cc: "mailplusit@mailplus.com.au",
        replyTo: "mailplusit@mailplus.com.au",
        subject,
        html: htmlContent,
      });
      console.log(`[onProofUploadAccessGranted] Sent email via Nodemailer to ${recipientEmail} (CC: mailplusit@mailplus.com.au): ${info.messageId}`);
    } catch (err) {
      console.error(`[onProofUploadAccessGranted] Failed to send email to ${recipientEmail}:`, err);
    }
  }
});

// Upload proof image to gs://localmile-plus-pod-storage using Firebase Admin SDK
export const uploadProofImageHttp = onRequest({
  cors: true,
}, async (req, res) => {
  if (req.method === "OPTIONS") {
    res.status(204).send();
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      res.status(401).json({ error: "Unauthorized: missing auth token" });
      return;
    }

    await admin.auth().verifyIdToken(idToken);

    const { storagePath, base64Data, contentType } = req.body || {};
    if (!storagePath || !base64Data || typeof storagePath !== "string" || typeof base64Data !== "string") {
      res.status(400).json({ error: "Missing storagePath or base64Data" });
      return;
    }

    if (!storagePath.startsWith("proof_uploads/")) {
      res.status(400).json({ error: "Invalid storagePath" });
      return;
    }

    const buffer = Buffer.from(base64Data, "base64");
    const bucketName = "localmile-plus-pod-storage";
    const bucket = admin.storage().bucket(bucketName);
    const file = bucket.file(storagePath);
    const downloadToken = crypto.randomUUID();

    await file.save(buffer, {
      contentType: contentType || "image/jpeg",
      metadata: {
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
    });

    const url = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(storagePath)}?alt=media&token=${downloadToken}`;
    res.status(200).json({ url, storagePath });
  } catch (err: any) {
    console.error("[uploadProofImageHttp] Error uploading proof image:", err);
    res.status(500).json({ error: err?.message || "Failed to upload proof image" });
  }
});

// Logic: onProofUploadAccessRevoked (Delete operator Auth account & users doc when proof_upload_access is deleted)
export const onProofUploadAccessRevoked = onDocumentDeleted({
  document: "companies/{companyId}/proof_upload_access/{emailId}",
  database: "(default)",
}, async (event) => {
  const snapshot = event.data;
  const { companyId, emailId } = event.params;
  const deletedData = snapshot?.data();
  const email = (deletedData?.email || emailId || "").toString().trim().toLowerCase();
  if (!email) return;

  const db = getDB();
  try {
    const authUser = await admin.auth().getUserByEmail(email);
    const userDocRef = db.collection("users").doc(authUser.uid);
    const userDoc = await userDocRef.get();
    const userRole = userDoc.exists ? userDoc.data()?.role : null;

    // Only delete if this is a dedicated operator account (or has no users doc), never delete admin/parent/customer accounts
    if (!userDoc.exists || userRole === "operator") {
      await admin.auth().deleteUser(authUser.uid);
      if (userDoc.exists) {
        await userDocRef.delete();
      }
      console.log(`[onProofUploadAccessRevoked] Deleted operator Auth user & profile for ${email} (${authUser.uid}) from company ${companyId}`);
    } else {
      console.log(`[onProofUploadAccessRevoked] Preserved non-operator Auth user ${email} (role=${userRole})`);
    }
  } catch (err: any) {
    if (err?.code === "auth/user-not-found") {
      console.log(`[onProofUploadAccessRevoked] No Auth user found for ${email}`);
      return;
    }
    console.error(`[onProofUploadAccessRevoked] Error revoking Auth user for ${email}:`, err);
  }
});

