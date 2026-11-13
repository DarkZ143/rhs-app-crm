import { NextResponse } from "next/server";
import { AdminApiError, callAdminApi, createDocument, getAdminSession, patchDocument } from "@/lib/firebase-rest-server";

type Body = Record<string, unknown>;
const text = (body: Body, key: string) => String(body[key] ?? "").trim();
const amount = (body: Body, key: string) => Number(body[key] ?? 0);

export async function POST(request: Request) {
  const session = await getAdminSession().catch(() => null);
  if (!session) return NextResponse.json({ error: "Admin session expired. Sign in again." }, { status: 401 });
  const body = await request.json().catch(() => ({})) as Body;
  const action = text(body, "action");
  const role = String(session.profile.role || "super_admin");
  const canMutate = role !== "read_only";
  const canManageLogins = ["super_admin", "operations_admin", "support_admin", "admin"].includes(role.toLowerCase());
  const actor = String(session.profile.name || session.profile.email || session.uid);
  const now = new Date().toISOString();

  const requireMutable = () => {
    if (!canMutate) throw new Error("Read-only admin accounts cannot make changes.");
  };
  const audit = (event: string, entityType: string, entityId: string, summary: string) =>
    createDocument("audit_logs", {
      adminUid: session.uid,
      adminName: actor,
      role,
      action: event,
      entityType,
      entityId,
      summary,
      timestamp: now,
    }, session.idToken);

  try {
    let result: unknown = { ok: true };
    switch (action) {
      case "setMembershipQuota": {
        requireMutable();
        const userId = text(body, "userId");
        const provider = text(body, "provider");
        const monthlyQuota = amount(body, "monthlyQuota");
        if (!userId || !["practo", "redcliffe", "thyrocare"].includes(provider)) throw new Error("Select a client and membership provider.");
        if (!Number.isInteger(monthlyQuota) || monthlyQuota < 0 || monthlyQuota > 10_000) throw new Error("Enter a monthly booking allowance from 0 to 10,000.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/membership-quota`, session.idToken, {
          provider, monthlyQuota, note: text(body, "note") || undefined,
        }, "POST");
        break;
      }
      case "adjustScore": {
        requireMutable();
        const userId = text(body, "userId");
        const field = text(body, "field");
        const delta = amount(body, "delta");
        if (!userId || !["staySecureScore", "healthScore"].includes(field)) throw new Error("Select a valid client score.");
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100) throw new Error("Enter a valid score change.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/scores`, session.idToken, { field, delta }, "POST");
        break;
      }
      case "setStaySecureTasks": {
        requireMutable();
        const userId = text(body, "userId");
        const values = body.completedTaskIds;
        const allowed = new Set([
          "redcliffe_cbc", "redcliffe_thyroid", "redcliffe_hba1c",
          "thyrocare_thyroid", "thyrocare_hba1c", "thyrocare_lipid", "thyrocare_vitamins",
          "practo_general_physician", "practo_dermatology", "practo_cardiology",
        ]);
        if (!userId || !Array.isArray(values) || values.length > allowed.size
          || values.some((value) => typeof value !== "string" || !allowed.has(value))
          || new Set(values).size !== values.length) {
          throw new Error("Select valid Stay Secure tracker activities.");
        }
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/stay-secure-tasks`, session.idToken, {
          completedTaskIds: values,
        }, "POST");
        break;
      }
      case "setPhoneLogin": {
        requireMutable();
        if (!canManageLogins) throw new Error("Your admin role cannot manage user logins.");
        const userId = text(body, "userId");
        const status = text(body, "status").toUpperCase();
        const phoneNumber = text(body, "phoneNumber");
        if (!userId || !["APPROVED", "NOT_APPROVED", "DISABLED"].includes(status)) {
          throw new Error("Select a valid client and phone login status.");
        }
        if (status === "APPROVED" && (!phoneNumber || text(body, "confirmedPhoneOwnership") !== "true")) {
          throw new Error("Enter the number and confirm that the user controls it before approving OTP login.");
        }
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/phone-login`, session.idToken, {
          ...(phoneNumber ? { phoneNumber } : {}), status,
        }, "POST");
        break;
      }
      case "createClient": {
        requireMutable();
        if (!canManageLogins) throw new Error("Your admin role cannot manage client accounts.");
        result = await callAdminApi("/admin/clients", session.idToken, {
          name: text(body, "name"),
          dateOfBirth: text(body, "dateOfBirth"),
          gender: text(body, "gender"),
          email: text(body, "email").toLowerCase(),
          phoneNumber: text(body, "phoneNumber"),
          password: String(body.password ?? ""),
          confirmedPhoneOwnership: text(body, "confirmedPhoneOwnership") === "true",
        }, "POST");
        break;
      }
      case "setClientAccountActive": {
        requireMutable();
        if (!canManageLogins) throw new Error("Your admin role cannot manage client accounts.");
        const userId = text(body, "userId");
        if (!userId || typeof body.active !== "boolean") throw new Error("Choose a client and account status.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/account-status`, session.idToken, {
          active: body.active,
        }, "POST");
        break;
      }
      case "reviewFamilyMember": {
        requireMutable();
        const memberId = text(body, "memberId");
        const status = text(body, "status").toUpperCase();
        const note = text(body, "note");
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(memberId)) throw new Error("Select a valid family member request.");
        if (!["APPROVED", "REJECTED"].includes(status)) throw new Error("Choose approve or reject for this family member request.");
        if (note.length > 200) throw new Error("The review note must be 200 characters or fewer.");
        result = await callAdminApi(`/admin/family-members/${encodeURIComponent(memberId)}/review`, session.idToken, {
          status,
          ...(note ? { note } : {}),
        }, "POST");
        break;
      }
      case "deleteClient": {
        requireMutable();
        if (role.toLowerCase() !== "super_admin") throw new Error("Only a super admin can permanently delete a client.");
        const userId = text(body, "userId");
        if (!userId) throw new Error("Enter a client ID.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}`, session.idToken, undefined, "DELETE");
        break;
      }
      case "setOrderStatus": {
        requireMutable();
        result = await callAdminApi(`/admin/orders/${encodeURIComponent(text(body, "orderId"))}/status`, session.idToken, {
          status: text(body, "status"), note: text(body, "note"),
        }, "POST");
        break;
      }
      case "clearOrderStatus": {
        requireMutable();
        result = await callAdminApi(`/admin/orders/${encodeURIComponent(text(body, "orderId"))}/status/clear-override`, session.idToken, {}, "POST");
        break;
      }
      case "checkPracto": {
        requireMutable();
        result = await callAdminApi(`/admin/practo-bookings/${encodeURIComponent(text(body, "transactionId"))}/check`, session.idToken, {}, "POST");
        break;
      }
      case "publishPracto": {
        requireMutable();
        result = await callAdminApi(`/admin/practo-bookings/${encodeURIComponent(text(body, "transactionId"))}/publish`, session.idToken, {}, "POST");
        break;
      }
      case "setClientStatus": {
        requireMutable();
        const clientId = text(body, "clientId");
        result = await callAdminApi(`/admin/clients/${encodeURIComponent(clientId)}/status`, session.idToken, {
          partnerTransactionId: text(body, "transactionId"),
          status: text(body, "status"),
          note: text(body, "note"),
          doctorName: text(body, "doctorName") || undefined,
          prescriptionLink: text(body, "prescriptionLink") || undefined,
          cancellationReason: text(body, "cancellationReason") || undefined,
        }, "POST");
        break;
      }
      case "replySupportTicket": {
        requireMutable();
        const ticketId = text(body, "ticketId");
        const reply = text(body, "reply");
        if (!ticketId || reply.length < 3 || reply.length > 2000) throw new Error("Enter a support ticket and a reply between 3 and 2,000 characters.");
        result = await callAdminApi(`/admin/lucky-ai/support-requests/${encodeURIComponent(ticketId)}/reply`, session.idToken, { reply }, "POST");
        break;
      }
      case "seedVendors": {
        requireMutable();
        result = await callAdminApi("/admin/vendors/seed", session.idToken, {}, "POST");
        break;
      }
      case "registerRedcliffeWebhook": {
        requireMutable();
        result = await callAdminApi("/admin/redcliffe/webhook/register", session.idToken, {}, "POST");
        break;
      }
      case "syncVendor": {
        requireMutable();
        result = await callAdminApi(`/admin/vendors/${encodeURIComponent(text(body, "vendorId"))}/sync`, session.idToken, {}, "POST");
        break;
      }
      case "saveMembershipPlan": {
        requireMutable();
        const benefits = Array.isArray(body.benefits) ? body.benefits : [];
        const planId = text(body, "planId");
        result = await callAdminApi(planId ? `/admin/membership-plans/${encodeURIComponent(planId)}` : "/admin/membership-plans", session.idToken, {
          name: text(body, "name"),
          description: text(body, "description"),
          validityDays: amount(body, "validityDays"),
          active: body.active !== false,
          benefits,
        }, planId ? "PATCH" : "POST");
        break;
      }
      case "setUserPlan": {
        requireMutable();
        const userId = text(body, "userId");
        if (!userId) throw new Error("Select a client before assigning a plan.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/plan`, session.idToken, {
          planId: text(body, "planId"),
          name: text(body, "name"),
          description: text(body, "description"),
          startDate: text(body, "startDate"),
          expiryDate: text(body, "expiryDate"),
          adminNote: text(body, "adminNote"),
          benefits: Array.isArray(body.benefits) ? body.benefits : [],
        }, "POST");
        break;
      }
      case "deactivateUserPlan": {
        requireMutable();
        const userId = text(body, "userId");
        if (!userId) throw new Error("Select a client before changing plan status.");
        result = await callAdminApi(`/admin/users/${encodeURIComponent(userId)}/plan/deactivate`, session.idToken, {}, "POST");
        break;
      }
      case "sendNotification": {
        requireMutable();
        const target = text(body, "target");
        if (!["all", "user", "users", "active_plan", "no_active_plan"].includes(target)) throw new Error("Choose a valid notification audience.");
        result = await callAdminApi("/admin/notifications", session.idToken, {
          target,
          ...(target === "user" ? { userId: text(body, "userId") } : {}),
          title: text(body, "title"),
          body: text(body, "body"),
          type: text(body, "type") || "announcement",
          priority: text(body, "priority") || "normal",
          pushEnabled: body.pushEnabled !== false,
          userIds: Array.isArray(body.userIds) ? body.userIds.map((value) => String(value)) : [],
          actionRoute: text(body, "actionRoute"),
          actionLabel: text(body, "actionLabel"),
          ...(text(body, "scheduledAt") ? { scheduledAt: text(body, "scheduledAt") } : {}),
        }, "POST");
        break;
      }
      case "cancelScheduledNotification": {
        requireMutable();
        const campaignId = text(body, "campaignId");
        if (!campaignId) throw new Error("Select a scheduled campaign to cancel.");
        result = await callAdminApi(`/admin/notifications/scheduled/${encodeURIComponent(campaignId)}`, session.idToken, undefined, "DELETE");
        break;
      }
      case "retryScheduledNotification": {
        requireMutable();
        const campaignId = text(body, "campaignId");
        if (!campaignId) throw new Error("Select a failed campaign to retry.");
        result = await callAdminApi(`/admin/notifications/scheduled/${encodeURIComponent(campaignId)}/retry`, session.idToken, {}, "POST");
        break;
      }
      case "addPartner": {
        requireMutable();
        result = await callAdminApi("/admin/partners", session.idToken, {
          name: text(body, "name"),
          code: text(body, "code"),
          tagline: text(body, "tagline"),
          baseUrl: text(body, "baseUrl"),
          authType: text(body, "authType"),
          authHeader: text(body, "authHeader") || "x-api-key",
          apiKey: text(body, "apiKey"),
          apiSecret: text(body, "apiSecret"),
          webhookSecret: text(body, "webhookSecret"),
        }, "POST");
        break;
      }
      case "requestVendorSync": {
        requireMutable();
        const id = text(body, "vendorId");
        await patchDocument(`companies/${id}`, { syncRequestedAt: now, integrationStatus: "sync_requested" }, session.idToken);
        await audit("PARTNER_SYNC_REQUESTED", "company", id, "Partner sync requested from the admin web panel.");
        break;
      }
      case "toggleVendor": {
        requireMutable();
        const id = text(body, "vendorId");
        const enabled = body.enabled === true;
        await patchDocument(`companies/${id}`, { enabled, updatedAt: now }, session.idToken);
        await audit("PARTNER_ENABLED_UPDATED", "company", id, `Provider enabled set to ${enabled}.`);
        break;
      }
      case "retryOrder": {
        requireMutable();
        const id = text(body, "orderId");
        await patchDocument(`orders/${id}`, { retryRequestedAt: now, retryRequestedBy: "admin" }, session.idToken);
        await audit("PARTNER_ORDER_RETRY_REQUESTED", "order", id, "Partner retry requested from the admin web panel.");
        break;
      }
      case "refreshOrder": {
        const id = text(body, "orderId");
        if (!id) throw new Error("Select an order to refresh.");
        result = await callAdminApi(`/orders/${encodeURIComponent(id)}/refresh`, session.idToken, {}, "POST");
        await audit("PARTNER_ORDER_STATUS_REFRESHED", "order", id, "Provider order status checked from the admin web panel.");
        break;
      }
      default:
        return NextResponse.json({ error: "Unknown admin action." }, { status: 400 });
    }
    return NextResponse.json({ data: result, ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Admin action failed." },
      { status: error instanceof AdminApiError ? error.status : 400 },
    );
  }
}
