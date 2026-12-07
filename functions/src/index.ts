import {createHash} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getAuth} from "firebase-admin/auth";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import {setGlobalOptions} from "firebase-functions";
import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import {google} from "googleapis";

const googlePlayServiceAccount = defineSecret("GOOGLE_PLAY_SERVICE_ACCOUNT");


const ANDROID_PACKAGE_NAME = "com.kirzgroup.wlinkjoin";

const subscriptionProducts = {
  adfree_monthly: {
    basePlanId: "monthly",
    planId: "ad_free",
  },
  adfree_quarterly: {
    basePlanId: "quarterly",
    planId: "ad_free",
  },
  adfree_halfyearly: {
    basePlanId: "halfyearly",
    planId: "ad_free",
  },
  adfree_yearly: {
    basePlanId: "yearly",
    planId: "ad_free",
  },
  unlimited_yearly: {
    basePlanId: "yearly",
    planId: "unlimited_premium",
  },
} as const;

/**
 * Verifies a subscription directly with Google Play.
 */
export const verifyGooglePlaySubscription = onCall(
  {
    region: "asia-south2",
    secrets: [googlePlayServiceAccount],
  },
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const productId = request.data?.productId;
    const purchaseToken = request.data?.purchaseToken;

    if (
      typeof productId !== "string" ||
      typeof purchaseToken !== "string" ||
      purchaseToken.length < 10 ||
      purchaseToken.length > 4096
    ) {
      throw new HttpsError(
        "invalid-argument",
        "A valid product ID and purchase token are required.",
      );
    }

    if (
      !Object.prototype.hasOwnProperty.call(
        subscriptionProducts,
        productId,
      )
    ) {
      throw new HttpsError(
        "invalid-argument",
        "This subscription product is not supported.",
      );
    }

    const config =
      subscriptionProducts[
        productId as keyof typeof subscriptionProducts
      ];

    const publisher = await getAndroidPublisher();

    let purchase;
    try {
      const response = await publisher.purchases.subscriptionsv2.get({
        packageName: ANDROID_PACKAGE_NAME,
        token: purchaseToken,
      });
      purchase = response.data;
    } catch {
      throw new HttpsError(
        "failed-precondition",
        "Google Play could not verify this subscription.",
      );
    }

    const lineItem = purchase.lineItems?.find(
      (item) => item.productId === productId,
    );

    if (
      !lineItem ||
      lineItem.offerDetails?.basePlanId !== config.basePlanId
    ) {
      throw new HttpsError(
        "failed-precondition",
        "The purchased subscription does not match this plan.",
      );
    }

    const allowedStates = [
      "SUBSCRIPTION_STATE_ACTIVE",
      "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
      "SUBSCRIPTION_STATE_CANCELED",
    ];

    const expiryTime = lineItem.expiryTime;
    const expiryMillis = expiryTime ? Date.parse(expiryTime) : 0;

    if (
      !purchase.subscriptionState ||
      !allowedStates.includes(purchase.subscriptionState) ||
      !Number.isFinite(expiryMillis) ||
      expiryMillis <= Date.now()
    ) {
      throw new HttpsError(
        "failed-precondition",
        "This subscription is not currently active.",
      );
    }

    const tokenHash = createHash("sha256")
      .update(purchaseToken)
      .digest("hex");

    const linkedTokenHash = purchase.linkedPurchaseToken ?
      createHash("sha256")
        .update(purchase.linkedPurchaseToken)
        .digest("hex") : null;

    const tokenRef = db.collection("googlePlayPurchaseTokens")
      .doc(tokenHash);
    const linkedTokenRef = linkedTokenHash ?
      db.collection("googlePlayPurchaseTokens")
        .doc(linkedTokenHash) : null;
    const membershipRef = db.collection("memberships").doc(uid);

    // Acknowledge the verified purchase before granting entitlement.
    if (
      purchase.acknowledgementState ===
      "ACKNOWLEDGEMENT_STATE_PENDING"
    ) {
      try {
        await publisher.purchases.subscriptions.acknowledge({
          packageName: ANDROID_PACKAGE_NAME,
          token: purchaseToken,
        });
      } catch {
        throw new HttpsError(
          "unavailable",
          "Google Play acknowledgement is pending. Please retry verification.",
        );
      }
    }

    await db.runTransaction(async (transaction) => {
      const tokenSnapshot = await transaction.get(tokenRef);
      const linkedSnapshot = linkedTokenRef ?
        await transaction.get(linkedTokenRef) : null;
      const membershipSnapshot = await transaction.get(membershipRef);

      if (
        tokenSnapshot.exists &&
        tokenSnapshot.data()?.uid !== uid
      ) {
        throw new HttpsError(
          "already-exists",
          "This purchase is already linked to another account.",
        );
      }

      if (
        linkedSnapshot?.exists &&
        linkedSnapshot.data()?.uid !== uid
      ) {
        throw new HttpsError(
          "already-exists",
          "The previous subscription belongs to another account.",
        );
      }

      const membership = membershipSnapshot.data();
      const currentTokenHash = membership?.subscriptionTokenHash ??
        membership?.purchaseTokenHash ?? null;
      const currentExpiry = membership?.subscriptionExpiresAt ??
        membership?.expiresAt;
      const currentExpiryMillis = currentExpiry instanceof Date ?
        currentExpiry.getTime() :
        typeof currentExpiry?.toDate === "function" ?
          currentExpiry.toDate().getTime() : 0;

      const sameSubscription = currentTokenHash === tokenHash;
      const replacesCurrentSubscription =
        linkedTokenHash !== null &&
        linkedTokenHash === currentTokenHash;
      const previousSubscriptionExpired =
        !Number.isFinite(currentExpiryMillis) ||
        currentExpiryMillis <= Date.now();

      if (
        currentTokenHash &&
        !sameSubscription &&
        !replacesCurrentSubscription &&
        !previousSubscriptionExpired
      ) {
        throw new HttpsError(
          "failed-precondition",
          "Another active subscription is already linked to this account.",
        );
      }

      transaction.set(tokenRef, {
        uid,
        productId,
        linkedTokenHash,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});

      // Merge preserves lifetimeAdFree and lifetime purchase details.
      transaction.set(membershipRef, {
        uid,
        planId: config.planId,
        productId,
        basePlanId: config.basePlanId,
        purchaseType: "subscription",
        status: "active",
        autoRenewEnabled:
          lineItem.autoRenewingPlan?.autoRenewEnabled ?? false,
        expiresAt: new Date(expiryMillis),
        purchaseTokenHash: tokenHash,
        subscriptionPlanId: config.planId,
        subscriptionProductId: productId,
        subscriptionBasePlanId: config.basePlanId,
        subscriptionStatus: "active",
        subscriptionAutoRenewEnabled:
          lineItem.autoRenewingPlan?.autoRenewEnabled ?? false,
        subscriptionExpiresAt: new Date(expiryMillis),
        subscriptionTokenHash: tokenHash,
        updatedAt: FieldValue.serverTimestamp(),
        verifiedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
    });

    return {
      success: true,
      planId: config.planId,
      productId,
      expiresAt: expiryTime,
      autoRenewEnabled:
        lineItem.autoRenewingPlan?.autoRenewEnabled ?? false,
    };
  },
);

/**
 * Verifies a lifetime purchase directly with Google Play.
 */
export const verifyGooglePlayLifetimePurchase = onCall(
  {
    region: "asia-south2",
    secrets: [googlePlayServiceAccount],
  },
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const productId = request.data?.productId;
    const purchaseToken = request.data?.purchaseToken;

    if (
      productId !== "adfree_lifetime" ||
      typeof purchaseToken !== "string" ||
      purchaseToken.length < 10 ||
      purchaseToken.length > 4096
    ) {
      throw new HttpsError(
        "invalid-argument",
        "A valid lifetime product ID and purchase token are required.",
      );
    }

    const publisher = await getAndroidPublisher();

    let purchase;
    try {
      const response = await publisher.purchases.products.get({
        packageName: ANDROID_PACKAGE_NAME,
        productId: "adfree_lifetime",
        token: purchaseToken,
      });
      purchase = response.data;
    } catch {
      throw new HttpsError(
        "failed-precondition",
        "Google Play could not verify this lifetime purchase.",
      );
    }

    if (
      purchase.productId !== "adfree_lifetime" ||
      purchase.purchaseState !== 0
    ) {
      throw new HttpsError(
        "failed-precondition",
        "This lifetime purchase is not completed or valid.",
      );
    }

    const tokenHash = createHash("sha256")
      .update(purchaseToken)
      .digest("hex");

    const tokenRef = db.collection("googlePlayPurchaseTokens")
      .doc(tokenHash);
    const membershipRef = db.collection("memberships").doc(uid);

    // Acknowledge the verified one-time purchase before granting entitlement.
    if (purchase.acknowledgementState === 0) {
      try {
        await publisher.purchases.products.acknowledge({
          packageName: ANDROID_PACKAGE_NAME,
          productId: "adfree_lifetime",
          token: purchaseToken,
        });
      } catch {
        throw new HttpsError(
          "unavailable",
          "Google Play acknowledgement is pending. Please retry verification.",
        );
      }
    }

    await db.runTransaction(async (transaction) => {
      const tokenSnapshot = await transaction.get(tokenRef);

      if (
        tokenSnapshot.exists &&
        tokenSnapshot.data()?.uid !== uid
      ) {
        throw new HttpsError(
          "already-exists",
          "This purchase is already linked to another account.",
        );
      }

      const membershipSnapshot = await transaction.get(membershipRef);
      const membership = membershipSnapshot.data();

      if (
        membership?.lifetimeAdFree === true &&
        membership?.lifetimePurchaseTokenHash &&
        membership.lifetimePurchaseTokenHash !== tokenHash
      ) {
        throw new HttpsError(
          "already-exists",
          "A different lifetime purchase is already linked to this account.",
        );
      }

      transaction.set(tokenRef, {
        uid,
        productId: "adfree_lifetime",
        purchaseType: "one_time",
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});

      // Merge preserves the user's existing subscription entitlement.
      transaction.set(membershipRef, {
        uid,
        lifetimeAdFree: true,
        lifetimePurchaseType: "one_time",
        lifetimeProductId: "adfree_lifetime",
        lifetimePurchaseTokenHash: tokenHash,
        lifetimeOrderId: purchase.orderId ?? null,
        lifetimeVerifiedAt: FieldValue.serverTimestamp(),

        // Legacy fields retained until quota logic is updated.
        lifetime: true,
        updatedAt: FieldValue.serverTimestamp(),
        verifiedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
    });

    return {
      success: true,
      planId: "ad_free",
      productId: "adfree_lifetime",
      lifetime: true,
    };
  },
);

initializeApp();

setGlobalOptions({maxInstances: 10});

const db = getFirestore();

/**
 * Returns the authenticated user's effective membership.
 */
export const getMembershipStatus = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const snapshot = await db.collection("memberships").doc(uid).get();
    const membership = snapshot.data();

    const expiry = membership?.subscriptionExpiresAt ??
      membership?.expiresAt;
    const expiryMillis = expiry instanceof Date ?
      expiry.getTime() :
      typeof expiry?.toDate === "function" ?
        expiry.toDate().getTime() : 0;

    const subscriptionActive =
      (membership?.subscriptionStatus ?? membership?.status) === "active" &&
      Number.isFinite(expiryMillis) &&
      expiryMillis > Date.now();

    const subscriptionPlan =
      membership?.subscriptionPlanId ?? membership?.planId;

    const lifetimeAdFree =
      membership?.lifetimeAdFree === true ||
      membership?.lifetime === true;

    let planId = "free";
    let monthlyLimit = 4;

    if (subscriptionActive && subscriptionPlan === "unlimited_premium") {
      planId = "unlimited_premium";
      monthlyLimit = -1;
    } else if (
      subscriptionActive && subscriptionPlan === "ad_free"
    ) {
      planId = "ad_free";
      monthlyLimit = 16;
    } else if (lifetimeAdFree) {
      planId = "ad_free";
      monthlyLimit = 16;
    }

    return {
      success: true,
      planId,
      isAdFree: planId !== "free",
      monthlyLimit,
      subscriptionActive,
      lifetimeAdFree,
      subscriptionExpiresAt: expiryMillis || null,
    };
  },
);


/**
 * Creates an authenticated Google Play Developer API client.
 * @return {Promise} Authenticated Android Publisher API client.
 */
async function getAndroidPublisher() {
  let credentials: {
    client_email: string;
    private_key: string;
  };

  try {
    credentials = JSON.parse(googlePlayServiceAccount.value());
  } catch {
    throw new HttpsError(
      "internal",
      "Google Play service account configuration is invalid.",
    );
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });

  return google.androidpublisher({
    version: "v3",
    auth,
  });
}


const issueOptions: Record<string, string[]> = {
  "Account & Profile": [
    "Login or account access",
    "Profile details",
    "Account settings",
  ],
  "Group Submission": [
    "Cannot submit a group",
    "Submission form issue",
    "Submission limit question",
  ],
  "Group Link": [
    "Invite link is invalid",
    "Group link has expired",
    "Cannot join a group",
  ],
  "Group Listing": [
    "Wrong group information",
    "Duplicate group",
    "Report inappropriate group",
  ],
  "Saved Groups": [
    "Cannot save a group",
    "Saved group is missing",
  ],
  "App & Technical": [
    "App not opening",
    "App is slow or freezing",
    "Display or navigation issue",
  ],
  "Privacy & Safety": [
    "Report spam or scam",
    "Privacy concern",
    "Abusive or harmful content",
  ],
  "Other": [
    "Suggestion or feedback",
    "Other issue",
  ],
};

const categories = [
  "Art/Design/Photography",
  "Auto/Vehicle",
  "Business/Advertising/Marketing",
  "Comedy/Funny",
  "Dating/Flirting/Chatting",
  "Education/School",
  "Entertainment/Masti",
  "Family/Relationships",
  "Fan Club/Celebrities",
  "Fashion/Style/Clothing",
  "Film/Animation",
  "Food/Drinks",
  "Gaming/Apps",
  "Health/Beauty/Fitness",
  "Jobs/Career",
  "Money/Earning",
  "Music/Audio/Songs",
  "News/Magazines/Politics",
  "Pets/Animals/Nature",
  "Roleplay/Comics",
  "Science/Technology",
  "Shopping/Buy/Sell",
  "Social/Friendship/Community",
  "Spiritual/Devotional",
  "Sports/Games",
  "Thoughts/Quotes/Jokes",
  "Travel/Local/Place",
  "Food & Recipes",
  "Local Community",
  "Parenting & Kids",
  "Vehicles & Transport",
  "Other Communities",
];

type GroupInput = {
  id: string;
  name: string;
  currentLink: string;
  imageUrl: string;
  category: string;
  country: string;
  state: string;
  city: string;
  language: string;
  description: string;
  rules: string;
  ownerContact: string;
  showOwnerContact: boolean;
};

/**
 * Checks authentication and returns the caller UID.
 * @param {object} request Callable request containing authentication data.
 * @return {string} Authenticated user's UID.
 */
/**
 * Registers the current installation as the only active email device.
 */
export const registerDeviceSession = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = requireAuth(request);
    const sessionId = request.data?.sessionId;

    if (
      typeof sessionId !== "string" ||
      !/^[A-Za-z0-9_-]{40,128}$/.test(sessionId)
    ) {
      throw new HttpsError("invalid-argument", "Invalid device session.");
    }

    const user = await getAuth().getUser(uid);

    if (!user.email || user.providerData.length === 0) {
      throw new HttpsError(
        "failed-precondition",
        "An email account is required for device registration.",
      );
    }

    if (!user.emailVerified) {
      throw new HttpsError(
        "failed-precondition",
        "Please verify your email before registering this device.",
      );
    }

    const auth = getAuth();
    const sessionRef = db.collection("deviceSessions").doc(uid);
    const existingClaims = user.customClaims ?? {};

    // Invalidate the previous device before updating its token claims.
    await sessionRef.set({
      sessionId,
      email: user.email.toLowerCase(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await auth.setCustomUserClaims(uid, {
      ...existingClaims,
      deviceSessionId: sessionId,
    });

    // Confirm that this registration was not replaced concurrently.
    const [latestSession, latestUser] = await Promise.all([
      sessionRef.get(),
      auth.getUser(uid),
    ]);

    if (
      latestSession.data()?.sessionId !== sessionId ||
      latestUser.customClaims?.deviceSessionId !== sessionId
    ) {
      throw new HttpsError(
        "aborted",
        "Another device registration replaced this session. Please try again.",
      );
    }

    return {success: true};
  },
);

/**
 * Requires an authenticated Firebase user.
 * @param {object} request - The authenticated callable request.
 * @return {string} The authenticated user's UID.
 */
function requireAuth(request: {
  auth?: {uid: string} | undefined;
}): string {
  const uid = request.auth?.uid;

  if (!uid) {
    throw new HttpsError("unauthenticated", "Authentication required.");
  }

  return uid;
}

/**
 * Verifies that an email user's device session is still active.
 * Anonymous guest accounts retain existing authentication behavior.
 * @param {object} request - Authenticated callable request with session claims.
 * @return {Promise<string>} The authenticated user's UID.
 */
async function requireActiveDeviceSession(request: {
  auth?: {
    uid: string;
    token?: Record<string, unknown>;
  } | undefined;
}): Promise<string> {
  const uid = requireAuth(request);

  const token = request.auth?.token ?? {};
  const isAnonymous = token.firebase &&
    typeof token.firebase === "object" &&
    (token.firebase as Record<string, unknown>).sign_in_provider ===
      "anonymous";

  if (isAnonymous) {
    return uid;
  }

  if (token.email_verified !== true) {
    throw new HttpsError(
      "failed-precondition",
      "Please verify your email before using this feature.",
    );
  }

  const sessionId = token.deviceSessionId;

  if (typeof sessionId !== "string" || sessionId.length < 40) {
    throw new HttpsError(
      "failed-precondition",
      "This device is not registered. Please sign in again.",
    );
  }

  const sessionSnapshot = await db.collection("deviceSessions")
    .doc(uid).get();

  if (
    !sessionSnapshot.exists ||
    sessionSnapshot.data()?.sessionId !== sessionId
  ) {
    throw new HttpsError(
      "permission-denied",
      "This account is active on another device. Please sign in again.",
    );
  }

  return uid;
}

/**
 * Validates and parses the submitted group payload.
 * @param {unknown} value Untrusted group payload.
 * @return {GroupInput} Validated group input.
 */
function getGroupInput(value: unknown): GroupInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpsError("invalid-argument", "Invalid group information.");
  }

  const data = value as Record<string, unknown>;

  const stringFields = [
    "id",
    "name",
    "currentLink",
    "imageUrl",
    "category",
    "country",
    "state",
    "city",
    "language",
    "description",
    "rules",
    "ownerContact",
  ];

  for (const field of stringFields) {
    if (typeof data[field] !== "string") {
      throw new HttpsError(
        "invalid-argument",
        `Invalid ${field} field.`,
      );
    }
  }

  if (typeof data.showOwnerContact !== "boolean") {
    throw new HttpsError(
      "invalid-argument",
      "Invalid contact visibility setting.",
    );
  }

  return data as unknown as GroupInput;
}

/**
 * Validates and normalizes a WhatsApp invite link.
 * @param {string} value Submitted WhatsApp invite link.
 * @return {string} Normalized invite link.
 */
function normalizeWhatsAppLink(value: string): string {
  let parsed: URL;

  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HttpsError(
      "invalid-argument",
      "Only valid WhatsApp Group Invite Links are allowed.",
    );
  }

  const inviteCode = parsed.pathname.replace(/^\/+|\/+$/g, "");

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "chat.whatsapp.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(inviteCode)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Only WhatsApp Group Invite Links are allowed.",
    );
  }

  return `https://chat.whatsapp.com/${inviteCode}`;
}

/**
 * Creates a deterministic document ID for an invite link.
 * @param {string} link Normalized WhatsApp invite link.
 * @return {string} SHA-256 document ID.
 */
function linkDocumentId(link: string): string {
  return createHash("sha256").update(link).digest("hex");
}

/**
 * Returns the current calendar month in India.
 * @return {string} Month key in YYYY-MM format.
 */
function indiaMonthKey(): string {
  const indiaTime = new Date(Date.now() + 330 * 60 * 1000);
  const year = indiaTime.getUTCFullYear();
  const month = String(indiaTime.getUTCMonth() + 1).padStart(2, "0");

  return `${year}-${month}`;
}

/**
 * Validates group fields before they reach Firestore.
 * @param {GroupInput} group Submitted group data.
 * @param {string} uid Authenticated owner UID.
 * @return {Object} Validated group data.
 */
function validateGroup(
  group: GroupInput,
  uid: string,
): GroupInput & {currentLink: string} {
  const clean = {
    ...group,
    id: group.id.trim(),
    name: group.name.trim(),
    currentLink: normalizeWhatsAppLink(group.currentLink),
    imageUrl: group.imageUrl.trim(),
    category: group.category.trim(),
    country: group.country.trim(),
    state: group.state.trim(),
    city: group.city.trim(),
    language: group.language.trim(),
    description: group.description.trim(),
    rules: "",
    ownerContact: group.showOwnerContact ?
      group.ownerContact.trim() : "",
  };

  if (!/^[A-Za-z0-9_-]{1,80}$/.test(clean.id)) {
    throw new HttpsError("invalid-argument", "Invalid group ID.");
  }

  if (clean.name.length === 0 || clean.name.length > 20) {
    throw new HttpsError(
      "invalid-argument",
      "Group name must contain 1 to 20 characters.",
    );
  }

  if (!categories.includes(clean.category)) {
    throw new HttpsError("invalid-argument", "Invalid group category.");
  }

  const wordCount = clean.description.length === 0 ?
    0 : clean.description.split(/\s+/).length;

  if (wordCount < 1 || wordCount > 50) {
    throw new HttpsError(
      "invalid-argument",
      "Description must contain 1 to 50 words.",
    );
  }

  if (
    clean.imageUrl !== "" &&
    !new RegExp(
      "^https://firebasestorage\\.googleapis\\.com/v0/b/" +
      "w-link-join\\.firebasestorage\\.app/o/group_images%2F" +
      uid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
      "%2F" + clean.id +
      "%2Fimage\\?alt=media&token=.+$",
    ).test(clean.imageUrl)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Invalid group image URL.",
    );
  }

  return clean;
}

/**
 * Creates the standard duplicate invite-link error.
 * @return {HttpsError} Duplicate-link error.
 */
function duplicateLinkError(): HttpsError {
  return new HttpsError(
    "already-exists",
    "This WhatsApp group has already been added. " +
    "Please submit a different group link.",
  );
}

/**
 * Checks the link registry and existing group documents.
 * @param {FirebaseFirestore.Transaction} transaction Firestore transaction.
 * @param {string} link Normalized invite link.
 * @param {string} groupId Current group ID.
 * @return {Promise<void>} Resolves when the link is available.
 */
async function checkDuplicateLink(
  transaction: FirebaseFirestore.Transaction,
  link: string,
  groupId: string,
): Promise<void> {
  const linkRef = db.collection("groupLinks").doc(linkDocumentId(link));

  const currentQuery = db.collection("groups")
    .where("currentLink", "==", link).limit(1);

  const currentSlashQuery = db.collection("groups")
    .where("currentLink", "==", `${link}/`).limit(1);

  const previousQuery = db.collection("groups")
    .where("previousLink", "==", link).limit(1);

  const previousSlashQuery = db.collection("groups")
    .where("previousLink", "==", `${link}/`).limit(1);

  const [linkSnapshot, current, currentSlash, previous, previousSlash] =
    await Promise.all([
      transaction.get(linkRef),
      transaction.get(currentQuery),
      transaction.get(currentSlashQuery),
      transaction.get(previousQuery),
      transaction.get(previousSlashQuery),
    ]);

  if (
    linkSnapshot.exists &&
    linkSnapshot.data()?.groupId !== groupId
  ) {
    throw duplicateLinkError();
  }

  for (const snapshot of [
    current,
    currentSlash,
    previous,
    previousSlash,
  ]) {
    if (snapshot.docs.some((doc) => doc.id !== groupId)) {
      throw duplicateLinkError();
    }
  }
}

/**
 * Builds the Firestore document fields for a group.
 * @param {Object} group Validated group data.
 * @param {string} uid Owner UID.
 * @param {string} previousLink Previous invite link.
 * @param {boolean} isNew Whether this is a new group.
 * @return {Record<string, unknown>} Firestore group document data.
 */
function groupDocumentData(
  group: GroupInput & {currentLink: string},
  uid: string,
  previousLink: string,
  isNew: boolean,
): Record<string, unknown> {
  const now = FieldValue.serverTimestamp();

  return {
    id: group.id,
    name: group.name,
    currentLink: group.currentLink,
    previousLink,
    imageUrl: group.imageUrl,
    category: group.category,
    subcategory: "",
    country: group.country,
    state: group.state,
    city: group.city,
    language: group.language,
    description: group.description,
    rules: group.rules,
    ownerContact: group.ownerContact,
    showOwnerContact: group.showOwnerContact,
    ownerUid: uid,
    approvalStatus: "approved",
    verificationStatus: isNew ? "pending" : undefined,
    viewCount: isNew ? 0 : undefined,
    joinClickCount: isNew ? 0 : undefined,
    createdAt: isNew ? now : undefined,
    updatedAt: now,
  };
}

export const createSupportTicket = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const category = request.data?.category;
    const issue = request.data?.issue;
    const message = request.data?.message;

    if (
      typeof category !== "string" ||
      !Object.prototype.hasOwnProperty.call(issueOptions, category)
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Please select a valid issue category.",
      );
    }

    if (
      typeof issue !== "string" ||
      !issueOptions[category].includes(issue)
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Please select a valid issue type.",
      );
    }

    if (
      typeof message !== "string" ||
      message.trim().length === 0 ||
      message.trim().length > 3000
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Your message must contain 1 to 3000 characters.",
      );
    }

    const ticketRef = db.collection("supportTickets").doc();

    await ticketRef.set({
      uid,
      category,
      issue,
      message: message.trim(),
      status: "open",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {success: true, ticketId: ticketRef.id};
  },
);

export const submitGroup = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const group = validateGroup(getGroupInput(request.data?.group), uid);
    const groupRef = db.collection("groups").doc(group.id);
    const quotaRef = db.collection("userQuotas").doc(uid);
    const membershipRef = db.collection("memberships").doc(uid);
    const linkRef = db.collection("groupLinks").doc(
      linkDocumentId(group.currentLink),
    );
    const monthKey = indiaMonthKey();

    await db.runTransaction(async (transaction) => {
      const [groupSnapshot, quotaSnapshot, membershipSnapshot] =
        await Promise.all([
          transaction.get(groupRef),
          transaction.get(quotaRef),
          transaction.get(membershipRef),
        ]);

      if (groupSnapshot.exists) {
        throw new HttpsError(
          "already-exists",
          "This group ID already exists.",
        );
      }

      const membership = membershipSnapshot.data();
      const expiry = membership?.expiresAt;
      const expiryMillis = expiry instanceof Date ?
        expiry.getTime() :
        typeof expiry?.toDate === "function" ?
          expiry.toDate().getTime() : 0;

      const membershipActive =
        membership?.status === "active" &&
        (
          membership?.lifetime === true ||
          (
            Number.isFinite(expiryMillis) &&
            expiryMillis > Date.now()
          )
        );

      const planId = membershipActive ?
        membership?.planId : "free";

      let monthlyLimit = 4;

      if (planId === "ad_free") {
        monthlyLimit = 16;
      } else if (planId === "unlimited_premium") {
        monthlyLimit = Number.POSITIVE_INFINITY;
      }

      const quotaData = quotaSnapshot.data();
      const used = quotaData?.monthKey === monthKey ?
        Number(quotaData?.submissionCount ?? 0) : 0;

      if (used >= monthlyLimit) {
        const message = planId === "ad_free" ?
          "Ad-Free Plan limit reached. You can submit 16 groups per month." :
          "Free Plan limit reached. You can submit 4 groups per month.";

        throw new HttpsError(
          "resource-exhausted",
          message,
        );
      }

      await checkDuplicateLink(transaction, group.currentLink, group.id);

      transaction.create(groupRef, {
        ...groupDocumentData(group, uid, "", true),
        createdAt: FieldValue.serverTimestamp(),
      });

      transaction.set(linkRef, {
        groupId: group.id,
        ownerUid: uid,
        link: group.currentLink,
        createdAt: FieldValue.serverTimestamp(),
      });

      transaction.set(quotaRef, {
        monthKey,
        submissionCount: used + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return {success: true, groupId: group.id};
  },
);

export const updateGroup = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const group = validateGroup(getGroupInput(request.data?.group), uid);
    const groupRef = db.collection("groups").doc(group.id);
    const quotaRef = db.collection("userQuotas").doc(uid);
    const membershipRef = db.collection("memberships").doc(uid);
    const monthKey = indiaMonthKey();

    await db.runTransaction(async (transaction) => {
      const [groupSnapshot, quotaSnapshot, membershipSnapshot] =
        await Promise.all([
          transaction.get(groupRef),
          transaction.get(quotaRef),
          transaction.get(membershipRef),
        ]);

      if (!groupSnapshot.exists) {
        throw new HttpsError("not-found", "Group not found.");
      }

      const existing = groupSnapshot.data()!;

      if (existing.ownerUid !== uid) {
        throw new HttpsError(
          "permission-denied",
          "You are not allowed to edit this group.",
        );
      }

      const oldLink = normalizeWhatsAppLink(
        String(existing.currentLink ?? ""),
      );
      const oldPrevious = existing.previousLink ?
        normalizeWhatsAppLink(String(existing.previousLink)) : "";

      const editableFields = [
        "name",
        "currentLink",
        "imageUrl",
        "category",
        "country",
        "state",
        "city",
        "language",
        "description",
        "rules",
        "ownerContact",
        "showOwnerContact",
      ] as const;

      const changed = editableFields.some((field) =>
        group[field] !== (
          field === "currentLink" ? oldLink : existing[field]
        ),
      );

      if (!changed) {
        return;
      }

      const membership = membershipSnapshot.data();
      const expiry = membership?.expiresAt;
      const expiryMillis = expiry instanceof Date ?
        expiry.getTime() :
        typeof expiry?.toDate === "function" ?
          expiry.toDate().getTime() : 0;

      const membershipActive =
        membership?.status === "active" &&
        (
          membership?.lifetime === true ||
          (
            Number.isFinite(expiryMillis) &&
            expiryMillis > Date.now()
          )
        );

      const planId = membershipActive ?
        membership?.planId : "free";

      let monthlyLimit = 4;

      if (planId === "ad_free") {
        monthlyLimit = 16;
      } else if (planId === "unlimited_premium") {
        monthlyLimit = Number.POSITIVE_INFINITY;
      }

      const quotaData = quotaSnapshot.data();
      const used = quotaData?.monthKey === monthKey ?
        Number(quotaData?.submissionCount ?? 0) : 0;

      if (used >= monthlyLimit) {
        throw new HttpsError(
          "resource-exhausted",
          planId === "ad_free" ?
            "Ad-Free Plan limit reached. " +
            "Submissions and edits share 16 monthly actions." :
            "Free Plan limit reached. " +
            "Submissions and edits share 4 monthly actions.",
        );
      }

      const linkChanged = group.currentLink !== oldLink;

      if (linkChanged) {
        await checkDuplicateLink(transaction, group.currentLink, group.id);
      }

      const newPrevious = linkChanged ? oldLink : oldPrevious;

      const updateData: Record<string, unknown> = {
        name: group.name,
        currentLink: group.currentLink,
        previousLink: newPrevious,
        imageUrl: group.imageUrl,
        category: group.category,
        country: group.country,
        state: group.state,
        city: group.city,
        language: group.language,
        description: group.description,
        rules: group.rules,
        ownerContact: group.ownerContact,
        showOwnerContact: group.showOwnerContact,
        approvalStatus: "approved",
        verificationStatus: "pending",
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (linkChanged) {
        const newLinkRef = db.collection("groupLinks").doc(
          linkDocumentId(group.currentLink),
        );

        const oldLinkRef = db.collection("groupLinks").doc(
          linkDocumentId(oldLink),
        );

        transaction.set(newLinkRef, {
          groupId: group.id,
          ownerUid: uid,
          link: group.currentLink,
          createdAt: FieldValue.serverTimestamp(),
        });

        transaction.set(oldLinkRef, {
          groupId: group.id,
          ownerUid: uid,
          link: oldLink,
          createdAt: FieldValue.serverTimestamp(),
        });

        if (
          oldPrevious &&
          oldPrevious !== oldLink &&
          oldPrevious !== group.currentLink
        ) {
          const previousRef = db.collection("groupLinks").doc(
            linkDocumentId(oldPrevious),
          );
          transaction.delete(previousRef);
        }
      }

      transaction.update(groupRef, updateData);

      transaction.set(quotaRef, {
        monthKey,
        submissionCount: used + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return {success: true, groupId: group.id};
  },
);

/**
 * Verifies that the caller has the Super Admin custom claims.
 * @param {object} request Callable request.
 * @return {string} Authenticated admin UID.
 */
function requireSuperAdmin(request: {
  auth?: {
    uid: string;
    token: Record<string, unknown>;
  };
}): string {
  const uid = request.auth?.uid;
  const token = request.auth?.token;

  if (!uid || token?.admin !== true || token?.role !== "super_admin") {
    throw new HttpsError("permission-denied", "Super Admin access required.");
  }

  return uid;
}

/**
 * Lists pending groups for the Super Admin.
 */
export const listPendingGroups = onCall(
  {region: "asia-south2"},
  async (request) => {
    requireSuperAdmin(request);
    const limit = Math.min(
      Math.max(Number(request.data?.limit) || 30, 1),
      100,
    );

    const snapshot = await db.collection("groups")
      .where("approvalStatus", "==", "pending")
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();

    return {
      groups: snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      })),
    };
  },
);

/**
 * Approves or rejects a group.
 */
export const moderateGroup = onCall(
  {region: "asia-south2"},
  async (request) => {
    const adminUid = requireSuperAdmin(request);
    const groupId = request.data?.groupId;
    const decision = request.data?.decision;
    const reason = request.data?.reason;

    if (
      typeof groupId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(groupId)
    ) {
      throw new HttpsError("invalid-argument", "Invalid group ID.");
    }

    if (decision !== "approve" && decision !== "reject") {
      throw new HttpsError("invalid-argument", "Invalid moderation decision.");
    }

    if (
      reason !== undefined &&
      (typeof reason !== "string" || reason.trim().length > 1000)
    ) {
      throw new HttpsError("invalid-argument", "Invalid rejection reason.");
    }

    const groupRef = db.collection("groups").doc(groupId);

    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(groupRef);

      if (!snapshot.exists) {
        throw new HttpsError("not-found", "Group not found.");
      }

      if (snapshot.data()?.approvalStatus !== "pending") {
        throw new HttpsError(
          "failed-precondition",
          "Only pending groups can be moderated.",
        );
      }

      transaction.update(groupRef, {
        approvalStatus: decision === "approve" ? "approved" : "rejected",
        verificationStatus: decision === "approve" ? "verified" : "rejected",
        moderationReason: decision === "reject" ? (reason?.trim() || "") : "",
        moderatedBy: adminUid,
        moderatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return {success: true, groupId, decision};
  },
);

/**
 * Lists support tickets for the Super Admin.
 */
export const listSupportTickets = onCall(
  {region: "asia-south2"},
  async (request) => {
    requireSuperAdmin(request);
    const limit = Math.min(
      Math.max(Number(request.data?.limit) || 30, 1),
      100,
    );
    const status = request.data?.status;

    let query = db.collection("supportTickets")
      .orderBy("createdAt", "desc")
      .limit(limit);

    if (
      status === "open" ||
      status === "in_progress" ||
      status === "resolved"
    ) {
      query = db.collection("supportTickets")
        .where("status", "==", status)
        .orderBy("createdAt", "desc")
        .limit(limit);
    }

    const snapshot = await query.get();

    return {
      tickets: snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      })),
    };
  },
);

/**
 * Replies to a support ticket and updates its status.
 */
export const replySupportTicket = onCall(
  {region: "asia-south2"},
  async (request) => {
    const adminUid = requireSuperAdmin(request);
    const ticketId = request.data?.ticketId;
    const reply = request.data?.reply;
    const status = request.data?.status ?? "resolved";

    if (typeof ticketId !== "string" || ticketId.trim().length === 0) {
      throw new HttpsError("invalid-argument", "Invalid ticket ID.");
    }

    if (
      typeof reply !== "string" ||
      reply.trim().length === 0 ||
      reply.trim().length > 3000
    ) {
      throw new HttpsError(
        "invalid-argument",
        "Reply must contain 1 to 3000 characters.",
      );
    }

    if (status !== "resolved" && status !== "in_progress") {
      throw new HttpsError("invalid-argument", "Invalid ticket status.");
    }

    const ticketRef = db.collection("supportTickets").doc(ticketId.trim());
    const ticketSnapshot = await ticketRef.get();

    if (!ticketSnapshot.exists) {
      throw new HttpsError("not-found", "Support ticket not found.");
    }

    await ticketRef.update({
      adminReply: reply.trim(),
      status,
      repliedBy: adminUid,
      repliedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {success: true, ticketId};
  },
);

/**
 * Immediately deletes a group owned by the authenticated user.
 */
export const deleteMyGroup = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const groupId = request.data?.groupId;

    if (
      typeof groupId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(groupId)
    ) {
      throw new HttpsError("invalid-argument", "Invalid group ID.");
    }

    const groupRef = db.collection("groups").doc(groupId);

    await db.runTransaction(async (transaction) => {
      const groupSnapshot = await transaction.get(groupRef);

      if (!groupSnapshot.exists) {
        throw new HttpsError("not-found", "Group not found.");
      }

      const group = groupSnapshot.data()!;

      if (group.ownerUid !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Only the group owner can delete this group.",
        );
      }

      const currentLink = normalizeWhatsAppLink(
        String(group.currentLink ?? ""),
      );
      const previousLink = group.previousLink ?
        normalizeWhatsAppLink(String(group.previousLink)) : "";

      const currentLinkRef = db.collection("groupLinks")
        .doc(linkDocumentId(currentLink));
      const previousLinkRef = previousLink &&
          previousLink !== currentLink ?
        db.collection("groupLinks").doc(linkDocumentId(previousLink)) :
        null;

      const currentLinkSnapshot = await transaction.get(currentLinkRef);
      const previousLinkSnapshot = previousLinkRef ?
        await transaction.get(previousLinkRef) : null;

      transaction.delete(groupRef);

      if (
        currentLinkSnapshot.exists &&
        currentLinkSnapshot.data()?.groupId === groupId
      ) {
        transaction.delete(currentLinkRef);
      }

      if (
        previousLinkRef &&
        previousLinkSnapshot?.exists &&
        previousLinkSnapshot.data()?.groupId === groupId
      ) {
        transaction.delete(previousLinkRef);
      }
    });

    let storageImageDeleted = true;

    try {
      await getStorage().bucket().file(
        `group_images/${uid}/${groupId}/image`,
      ).delete({ignoreNotFound: true});
    } catch (error) {
      storageImageDeleted = false;
      console.error("Group image cleanup failed:", groupId, error);
    }

    return {success: true, groupId, storageImageDeleted};
  },
);

/**
 * Allows a group owner to request deletion.
 */
export const requestGroupDeletion = onCall(
  {region: "asia-south2"},
  async (request) => {
    const uid = await requireActiveDeviceSession(request);
    const groupId = request.data?.groupId;

    if (
      typeof groupId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(groupId)
    ) {
      throw new HttpsError("invalid-argument", "Invalid group ID.");
    }

    const groupRef = db.collection("groups").doc(groupId);
    const deletionRef = db.collection("groupDeletionRequests").doc(groupId);

    await db.runTransaction(async (transaction) => {
      const [groupSnapshot, deletionSnapshot] = await Promise.all([
        transaction.get(groupRef),
        transaction.get(deletionRef),
      ]);

      if (!groupSnapshot.exists) {
        throw new HttpsError("not-found", "Group not found.");
      }

      if (groupSnapshot.data()?.ownerUid !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Only the group owner can request deletion.",
        );
      }

      if (deletionSnapshot.data()?.status === "pending") {
        throw new HttpsError(
          "already-exists",
          "A deletion request is already pending.",
        );
      }

      transaction.set(deletionRef, {
        groupId,
        ownerUid: uid,
        status: "pending",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return {success: true, groupId};
  },
);

/**
 * Lists group deletion requests for the Super Admin.
 */
export const listGroupDeletionRequests = onCall(
  {region: "asia-south2"},
  async (request) => {
    requireSuperAdmin(request);
    const limit = Math.min(
      Math.max(Number(request.data?.limit) || 30, 1),
      100,
    );

    const snapshot = await db.collection("groupDeletionRequests")
      .where("status", "==", "pending")
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();

    return {
      requests: snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      })),
    };
  },
);

/**
 * Approves or rejects a group deletion request.
 */
export const reviewGroupDeletion = onCall(
  {region: "asia-south2"},
  async (request) => {
    const adminUid = requireSuperAdmin(request);
    const groupId = request.data?.groupId;
    const decision = request.data?.decision;
    const reason = request.data?.reason;

    if (
      typeof groupId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(groupId)
    ) {
      throw new HttpsError("invalid-argument", "Invalid group ID.");
    }

    if (decision !== "approve" && decision !== "reject") {
      throw new HttpsError("invalid-argument", "Invalid deletion decision.");
    }

    if (
      reason !== undefined &&
      (typeof reason !== "string" || reason.trim().length > 1000)
    ) {
      throw new HttpsError("invalid-argument", "Invalid review reason.");
    }

    const groupRef = db.collection("groups").doc(groupId);
    const deletionRef = db.collection("groupDeletionRequests").doc(groupId);

    await db.runTransaction(async (transaction) => {
      const [groupSnapshot, deletionSnapshot] = await Promise.all([
        transaction.get(groupRef),
        transaction.get(deletionRef),
      ]);

      if (!groupSnapshot.exists || !deletionSnapshot.exists) {
        throw new HttpsError(
          "not-found", "Group or deletion request not found.",
        );
      }

      const group = groupSnapshot.data()!;
      const deletion = deletionSnapshot.data()!;

      if (deletion.status !== "pending") {
        throw new HttpsError(
          "failed-precondition",
          "This deletion request has already been reviewed.",
        );
      }

      if (deletion.ownerUid !== group.ownerUid) {
        throw new HttpsError(
          "failed-precondition",
          "Deletion request owner does not match the group owner.",
        );
      }

      if (decision === "reject") {
        transaction.update(deletionRef, {
          status: "rejected",
          reviewReason: reason?.trim() || "",
          reviewedBy: adminUid,
          reviewedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return;
      }

      const currentLink = normalizeWhatsAppLink(
        String(group.currentLink ?? ""),
      );
      const previousLink = group.previousLink ?
        normalizeWhatsAppLink(String(group.previousLink)) : "";

      const currentLinkRef = db.collection("groupLinks")
        .doc(linkDocumentId(currentLink));
      const previousLinkRef = previousLink ?
        db.collection("groupLinks").doc(linkDocumentId(previousLink)) : null;

      const currentLinkSnapshot = await transaction.get(currentLinkRef);
      const previousLinkSnapshot = previousLinkRef ?
        await transaction.get(previousLinkRef) : null;

      transaction.delete(groupRef);

      if (
        currentLinkSnapshot.exists &&
        currentLinkSnapshot.data()?.groupId === groupId
      ) {
        transaction.delete(currentLinkRef);
      }

      if (
        previousLinkRef &&
        previousLinkSnapshot?.exists &&
        previousLinkSnapshot.data()?.groupId === groupId
      ) {
        transaction.delete(previousLinkRef);
      }

      transaction.update(deletionRef, {
        status: "approved",
        reviewReason: reason?.trim() || "",
        reviewedBy: adminUid,
        reviewedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    return {success: true, groupId, decision};
  },
);
