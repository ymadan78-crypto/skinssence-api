let google;
try {
  google = require('googleapis').google;
} catch (e) {
  console.warn('[GoogleContactsService] googleapis module optional/not available yet');
}
const path = require('path');
const fs = require('fs');

/**
 * Service to sync newly registered Skinssence patients directly to Google Contacts.
 * Supports:
 *  1. Google Service Account (with optional Domain-Wide Delegation for Google Workspace)
 *  2. OAuth2 Refresh Token (standard and recommended for personal @gmail.com accounts)
 */
class GoogleContactsService {
  constructor() {
    this.authClient = null;
    this.peopleService = null;
    this.initialized = false;
    this.skinssenceGroupResourceName = null;
  }

  /**
   * Initializes Google Auth client using available configuration in environment.
   */
  async getPeopleClient() {
    if (!google) return null;
    if (this.peopleService) return this.peopleService;

    // Option A: Service Account via Key File or JSON string
    const keyFilePath = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH ||
      (fs.existsSync(path.join(__dirname, '../google-service-account.json'))
        ? path.join(__dirname, '../google-service-account.json')
        : null);

    const keyJsonString = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

    if (keyFilePath || keyJsonString) {
      try {
        let authConfig = {
          scopes: ['https://www.googleapis.com/auth/contacts']
        };

        if (keyFilePath && fs.existsSync(keyFilePath)) {
          authConfig.keyFile = keyFilePath;
        } else if (keyJsonString) {
          authConfig.credentials = JSON.parse(keyJsonString);
        }

        // For Google Workspace domain-wide delegation:
        if (process.env.GOOGLE_IMPERSONATED_USER_EMAIL) {
          authConfig.clientOptions = {
            subject: process.env.GOOGLE_IMPERSONATED_USER_EMAIL
          };
        }

        const auth = new google.auth.GoogleAuth(authConfig);
        this.authClient = await auth.getClient();
        this.peopleService = google.people({ version: 'v1', auth: this.authClient });
        this.initialized = true;
        console.log('[GoogleContactsService] Initialized with Service Account');
        return this.peopleService;
      } catch (err) {
        console.error('[GoogleContactsService] Failed to initialize Service Account:', err.message);
      }
    }

    // Option B: OAuth2 Client with Refresh Token (Universal for personal @gmail.com)
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN;

    if (clientId && clientSecret && refreshToken) {
      try {
        const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
        oauth2Client.setCredentials({ refresh_token: refreshToken });
        this.authClient = oauth2Client;
        this.peopleService = google.people({ version: 'v1', auth: oauth2Client });
        this.initialized = true;
        console.log('[GoogleContactsService] Initialized with OAuth2 Refresh Token');
        return this.peopleService;
      } catch (err) {
        console.error('[GoogleContactsService] Failed to initialize OAuth2:', err.message);
      }
    }

    return null;
  }

  /**
   * Finds or creates the "Skinssence Patients" contact label/group in Google Contacts
   */
  async getSkinssenceGroupResourceName(service) {
    if (this.skinssenceGroupResourceName) return this.skinssenceGroupResourceName;
    try {
      const res = await service.contactGroups.list();
      const groups = res.data.contactGroups || [];
      const match = groups.find(g => g.name === 'Skinssence Patients');
      if (match) {
        this.skinssenceGroupResourceName = match.resourceName;
        return this.skinssenceGroupResourceName;
      }
      // Create it if it doesn't exist
      const created = await service.contactGroups.create({
        requestBody: {
          contactGroup: { name: 'Skinssence Patients' }
        }
      });
      this.skinssenceGroupResourceName = created.data.resourceName;
      return this.skinssenceGroupResourceName;
    } catch (e) {
      console.warn('[GoogleContactsService] Could not resolve contact group:', e.message);
      return null;
    }
  }

  /**
   * Cleans and normalizes phone number to E.164 (+91XXXXXXXXXX) format
   */
  normalizePhone(phone) {
    if (!phone) return null;
    const digits = phone.toString().replace(/\D/g, '');
    if (!digits) return null;
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
    if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
    if (digits.length > 10 && !digits.startsWith('91')) return `+${digits}`;
    return `+91${digits}`;
  }

  /**
   * Returns last 10 digits for deduplication comparisons
   */
  last10Digits(phone) {
    if (!phone) return null;
    const digits = phone.toString().replace(/\D/g, '');
    if (digits.length < 10) return null;
    return digits.slice(-10);
  }

  /**
   * Builds Google People API contact payload for a patient
   */
  buildContactPayload(patient, normPhone, memberships) {
    const {
      first_name,
      last_name,
      skinssence_id,
      dob,
      gender,
      email,
      city
    } = patient;

    const fullName = `${(first_name || '').trim()} ${(last_name || '').trim()}`.trim();
    const displayName = `${fullName} (Skinssence ${skinssence_id})`;

    const contactPayload = {
      names: [
        {
          displayName: displayName,
          givenName: fullName,
          familyName: `(Skinssence ${skinssence_id})`
        }
      ],
      phoneNumbers: [
        {
          value: normPhone,
          type: 'mobile'
        }
      ],
      organizations: [
        {
          name: 'Skinssence Clinic',
          title: `Patient ${skinssence_id}`
        }
      ],
      biographies: [
        {
          value: `Skinssence ID: ${skinssence_id} | City: ${city || 'N/A'} | Gender: ${gender || 'N/A'} | DOB: ${dob || 'N/A'}`,
          contentType: 'TEXT_PLAIN'
        }
      ],
      memberships: memberships
    };

    if (email && email.trim() && email.includes('@')) {
      contactPayload.emailAddresses = [
        {
          value: email.trim(),
          type: 'home'
        }
      ];
    }

    return { contactPayload, displayName };
  }

  /**
   * Builds memberships array (My Contacts + Skinssence Patients label)
   */
  async buildMemberships(service) {
    const groupRes = await this.getSkinssenceGroupResourceName(service);
    const memberships = [
      {
        contactGroupMembership: {
          contactGroupResourceName: 'contactGroups/myContacts'
        }
      }
    ];
    if (groupRes) {
      memberships.push({
        contactGroupMembership: {
          contactGroupResourceName: groupRes
        }
      });
    }
    return memberships;
  }

  /**
   * Checks whether a 10-digit phone number already exists in Google Contacts
   */
  async contactExistsByPhone(service, tenDigits) {
    if (!tenDigits) return false;
    try {
      const res = await service.people.searchContacts({
        query: tenDigits,
        readMask: 'phoneNumbers'
      });
      const results = res.data?.results || [];
      return results.some(r =>
        (r.person?.phoneNumbers || []).some(pn => this.last10Digits(pn.value) === tenDigits)
      );
    } catch (e) {
      return false;
    }
  }

  /**
   * Syncs a patient to Google Contacts in real-time (skips if already saved).
   * Runs non-blockingly so failures never interrupt core clinic workflows.
   */
  async syncPatientContact(patient) {
    try {
      const service = await this.getPeopleClient();
      if (!service) {
        return { success: false, reason: 'GOOGLE_AUTH_NOT_CONFIGURED' };
      }

      const normPhone = this.normalizePhone(patient.mobile);
      const tenDigits = this.last10Digits(patient.mobile);
      if (!normPhone || !tenDigits) {
        console.warn(`[GoogleContactsService] Skipping sync for ${patient.skinssence_id}: No valid phone number.`);
        return { success: false, reason: 'NO_VALID_PHONE' };
      }

      const alreadyExists = await this.contactExistsByPhone(service, tenDigits);
      if (alreadyExists) {
        return { success: true, skipped: true, reason: 'ALREADY_EXISTS' };
      }

      const memberships = await this.buildMemberships(service);
      const { contactPayload, displayName } = this.buildContactPayload(patient, normPhone, memberships);

      const res = await service.people.createContact({
        requestBody: contactPayload
      });

      console.log(`[GoogleContactsService] Successfully synced patient to Google Contacts: ${displayName} (${normPhone})`);
      return { success: true, contact: res.data };
    } catch (err) {
      console.error(`[GoogleContactsService] Error syncing patient to Google Contacts:`, err.response?.data?.error?.message || err.message);
      return { success: false, error: err.message };
    }
  }

  /**
   * Backfills all patients missing from Google Contacts without creating duplicates.
   */
  async syncAllMissingPatients(patients = [], onProgress = null) {
    const service = await this.getPeopleClient();
    if (!service) {
      return { success: false, reason: 'GOOGLE_AUTH_NOT_CONFIGURED', error: 'Google Contacts credentials not configured on server.' };
    }

    const existingPhones = new Set();
    let pageToken = undefined;
    try {
      do {
        const listRes = await service.people.connections.list({
          resourceName: 'people/me',
          pageSize: 1000,
          personFields: 'phoneNumbers',
          pageToken
        });
        const connections = listRes.data?.connections || [];
        for (const person of connections) {
          for (const pn of (person.phoneNumbers || [])) {
            const d10 = this.last10Digits(pn.value);
            if (d10) existingPhones.add(d10);
          }
        }
        pageToken = listRes.data?.nextPageToken;
      } while (pageToken);
    } catch (err) {
      console.error('[GoogleContactsService] Failed listing existing contacts:', err.response?.data?.error?.message || err.message);
      return { success: false, error: err.response?.data?.error?.message || err.message };
    }

    const memberships = await this.buildMemberships(service);
    let synced = 0;
    let skipped = 0;
    let failed = 0;
    const errors = [];

    for (const patient of patients) {
      const normPhone = this.normalizePhone(patient.mobile);
      const tenDigits = this.last10Digits(patient.mobile);
      if (!normPhone || !tenDigits) {
        skipped++;
        continue;
      }
      if (existingPhones.has(tenDigits)) {
        skipped++;
        continue;
      }

      try {
        const { contactPayload } = this.buildContactPayload(patient, normPhone, memberships);
        await service.people.createContact({ requestBody: contactPayload });
        existingPhones.add(tenDigits);
        synced++;
        if (onProgress) onProgress({ totalPatients: patients.length, synced, skipped, failed });
        await new Promise(r => setTimeout(r, 120));
      } catch (err) {
        failed++;
        errors.push(`${patient.skinssence_id || patient.id}: ${err.response?.data?.error?.message || err.message}`);
        if (onProgress) onProgress({ totalPatients: patients.length, synced, skipped, failed });
      }
    }

    return {
      success: true,
      totalPatients: patients.length,
      existingInGoogle: existingPhones.size,
      synced,
      skipped,
      failed,
      errors: errors.slice(0, 10)
    };
  }
}

module.exports = new GoogleContactsService();
