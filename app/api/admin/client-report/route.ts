import { NextResponse } from "next/server";
import { apiUrl, getAdminSession } from "@/lib/firebase-rest-server";

const MAX_REPORT_BYTES = 10 * 1024 * 1024;
const allowedExtensions = new Set(["pdf", "jpg", "jpeg", "png"]);

export async function POST(request: Request) {
  const session = await getAdminSession().catch(() => null);
  if (!session) {
    return NextResponse.json({ error: "Admin session expired. Sign in again." }, { status: 401 });
  }
  if (String(session.profile.role || "").toLowerCase() === "read_only") {
    return NextResponse.json({ error: "Read-only admin accounts cannot publish reports." }, { status: 403 });
  }

  try {
    const form = await request.formData();
    const userId = String(form.get("userId") ?? "").trim();
    const title = String(form.get("title") ?? "").trim();
    const facility = String(form.get("facility") ?? "").trim();
    const summary = String(form.get("summary") ?? "").trim();
    const file = form.get("file");

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
      return NextResponse.json({ error: "Choose a valid client." }, { status: 400 });
    }
    if (title.length < 2 || title.length > 120 || !facility || facility.length > 120 || summary.length > 1000) {
      return NextResponse.json({ error: "Enter a valid report title, provider and note." }, { status: 400 });
    }
    if (!(file instanceof File) || file.size < 1 || file.size >= MAX_REPORT_BYTES) {
      return NextResponse.json({ error: "Choose a report file smaller than 10 MB." }, { status: 400 });
    }

    const fileName = file.name.trim();
    const fileExtension = fileName.split(".").at(-1)?.toLowerCase() ?? "";
    if (!fileName || fileName.length > 255 || !allowedExtensions.has(fileExtension)) {
      return NextResponse.json({ error: "Choose a PDF, JPG or PNG report." }, { status: 400 });
    }

    const metadata = Buffer.from(JSON.stringify({
      title,
      facility,
      summary,
      fileName,
      fileExtension,
    })).toString("base64url");
    const response = await fetch(
      apiUrl(`/admin/users/${encodeURIComponent(userId)}/reports/upload`),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.idToken}`,
          "Content-Type": "application/octet-stream",
          "X-Report-Metadata": metadata,
        },
        body: file,
        cache: "no-store",
      },
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const upstreamMessage = payload.error?.message;
      const message = response.status === 404 && upstreamMessage === "Route not found."
        ? "The report upload API is not deployed yet. Deploy the latest Cloud Functions and try again."
        : upstreamMessage || "The report could not be published.";
      return NextResponse.json(
        { error: message },
        { status: response.status === 404 && upstreamMessage === "Route not found." ? 503 : response.status },
      );
    }
    return NextResponse.json({ ok: true, data: payload.data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The report could not be published." },
      { status: 400 },
    );
  }
}
