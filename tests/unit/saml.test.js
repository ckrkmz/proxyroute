import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { signXml } from "@node-saml/node-saml/lib/xml.js";
import forge from "node-forge";
import {
  buildSamlAuthorizeUrl,
  SAML_ACS_PATH,
  formatX509Certificate,
  isSamlConfigured,
  generateSamlMetadata,
  pickSamlEmail,
  pickSamlDisplayName,
  validateSamlResponse,
} from "../../src/lib/auth/saml.js";
import { mergeWithDefaults } from "../../src/lib/db/repos/settingsRepo.js";

function testIdp() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 60_000);
  cert.setSubject([{ name: "commonName", value: "SAML fixture" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());

  const sign = (xml, node) => signXml(xml, node, { reference: `${node}/*[local-name()='Issuer']`, action: "after" }, {
    privateKey, signatureAlgorithm: "sha256", digestAlgorithm: "sha256",
  });
  return { cert: forge.pki.certificateToPem(cert), sign };
}

describe("SAML 2.0 Auth Engine Utilities", () => {
  describe("formatX509Certificate", () => {
    it("formats raw Base64 string into standard 64-column PEM block", () => {
      const rawBase64 = "MIIC1234567890123456789012345678901234567890123456789012345678901234567890";
      const formatted = formatX509Certificate(rawBase64);
      expect(formatted).toContain("-----BEGIN CERTIFICATE-----");
      expect(formatted).toContain("-----END CERTIFICATE-----");
      expect(formatted).toContain("MIIC123456789012345678901234567890123456789012345678901234567890");
      expect(formatted).toContain("\n1234567890\n");
    });

    it("cleans existing PEM header/footer and extra whitespace", () => {
      const rawPem = `
        -----BEGIN CERTIFICATE-----
        MIIC123456789012345678901234567890123456789012345678901234567890
        1234567890
        -----END CERTIFICATE-----
      `;
      const formatted = formatX509Certificate(rawPem);
      expect(formatted).toContain("-----BEGIN CERTIFICATE-----");
      expect(formatted.match(/BEGIN CERTIFICATE/g)?.length).toBe(1);
    });

    it("returns empty string for null, undefined, or invalid inputs", () => {
      expect(formatX509Certificate(null)).toBe("");
      expect(formatX509Certificate(undefined)).toBe("");
      expect(formatX509Certificate("   ")).toBe("");
    });
  });

  describe("isSamlConfigured", () => {
    it("returns true when entryPoint and cert are non-empty", () => {
      expect(
        isSamlConfigured({
          samlEntryPoint: "https://idp.example.com/sso",
          samlCert: "dummy-cert",
        })
      ).toBe(true);
    });

    it("returns false if entryPoint or cert is missing", () => {
      expect(isSamlConfigured({ samlEntryPoint: "https://idp.example.com/sso" })).toBe(false);
      expect(isSamlConfigured({ samlCert: "dummy-cert" })).toBe(false);
      expect(isSamlConfigured({})).toBe(false);
    });
  });

  describe("generateSamlMetadata", () => {
    it("generates valid SP XML metadata with Entity ID and ACS binding", () => {
      const settings = {
        samlEntryPoint: "https://idp.example.com/sso",
        samlIssuer: "urn:proxyroute:sp",
        samlCert: "MIIC123456789012345678901234567890123456789012345678901234567890",
      };
      const xml = generateSamlMetadata("https://localhost:20127", settings);
      expect(xml).toContain('entityID="urn:proxyroute:sp"');
      expect(xml).toContain('Location="https://localhost:20127/api/auth/saml/acs"');
      expect(xml).toContain('WantAssertionsSigned="true"');
    });
  });

  describe("InResponseTo Replay Validation", () => {
    const settings = { samlCert: "dummy-cert", baseUrl: "https://router.example.test" };
    const samlResponse = (attributes = "") => ({ SAMLResponse: Buffer.from(`<Response ${attributes}/>`).toString("base64") });

    it("rejects an unsolicited response without a browser request ID", async () => {
      await expect(validateSamlResponse(null, samlResponse(), "", settings)).rejects.toThrow(/SAML request ID/);
    });

    it.each([
      ["", /InResponseTo is missing/],
      ['InResponseTo="wrong-id"', /InResponseTo is not valid/],
    ])("uses node-saml to reject a missing or mismatched InResponseTo (%s)", async (attributes, error) => {
      const { requestId } = await buildSamlAuthorizeUrl(null, settings);
      await expect(validateSamlResponse(null, samlResponse(attributes), requestId, settings)).rejects.toThrow(error);
    });

    it("accepts a matching signed response and consumes the issued ID once", async () => {
      const idp = testIdp();
      const config = { ...settings, samlCert: idp.cert, samlIssuer: "urn:example:sp" };
      const { requestId } = await buildSamlAuthorizeUrl(null, config);
      const responsePath = "/*[local-name()='Response']";
      const callback = `${config.baseUrl}${SAML_ACS_PATH}`;
      const issued = new Date().toISOString();
      const expiry = new Date(Date.now() + 60_000).toISOString();
      const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_response" InResponseTo="${requestId}" Version="2.0" IssueInstant="${issued}" Destination="${callback}">
        <saml:Issuer>urn:example:idp</saml:Issuer>
        <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
        <saml:Assertion ID="_assertion" Version="2.0" IssueInstant="${issued}">
          <saml:Issuer>urn:example:idp</saml:Issuer>
          <saml:Subject><saml:NameID>user@example.test</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
            <saml:SubjectConfirmationData InResponseTo="${requestId}" NotOnOrAfter="${expiry}" Recipient="${callback}"/>
          </saml:SubjectConfirmation></saml:Subject>
          <saml:Conditions NotOnOrAfter="${expiry}"><saml:AudienceRestriction><saml:Audience>${config.samlIssuer}</saml:Audience></saml:AudienceRestriction></saml:Conditions>
        </saml:Assertion>
      </samlp:Response>`;
      const signed = idp.sign(idp.sign(response, `${responsePath}/*[local-name()='Assertion']`), responsePath);
      const body = { SAMLResponse: Buffer.from(signed).toString("base64") };
      await expect(validateSamlResponse(null, body, requestId, config)).resolves.toMatchObject({ inResponseTo: requestId, nameID: "user@example.test" });
      await expect(validateSamlResponse(null, body, requestId, config)).rejects.toThrow(/already used/);
    });

    it("throws error if samlCert is not configured", async () => {
      const rawXml = Buffer.from('<Response ID="123"></Response>').toString("base64");
      await expect(
        validateSamlResponse(null, { SAMLResponse: rawXml }, "req-123", {})
      ).rejects.toThrow(/Certificate/);
    });
  });

  describe("Claims Extraction", () => {
    const mockProfile = {
      email: "user@example.com",
      displayName: "Jane Doe",
      "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress": ["custom@example.com"],
      customEmail: "custom-email@example.com",
      customName: "Custom User",
    };

    it("pickSamlEmail extracts custom attribute or common claims", () => {
      expect(pickSamlEmail(mockProfile, {})).toBe("user@example.com");
      expect(
        pickSamlEmail(mockProfile, { samlAttributeEmail: "customEmail" })
      ).toBe("custom-email@example.com");
      expect(
        pickSamlEmail(
          { "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress": ["custom@example.com"] },
          {}
        )
      ).toBe("custom@example.com");
    });

    it("pickSamlDisplayName extracts custom attribute, common names, or falls back to email", () => {
      expect(pickSamlDisplayName(mockProfile, {})).toBe("Jane Doe");
      expect(
        pickSamlDisplayName(mockProfile, { samlAttributeName: "customName" })
      ).toBe("Custom User");
      expect(
        pickSamlDisplayName({ email: "user@example.com" }, {})
      ).toBe("user@example.com");
      expect(
        pickSamlDisplayName({ givenName: "Alice", surname: "Smith" }, {})
      ).toBe("Alice Smith");
    });
  });

  describe("Settings Repository Defaults", () => {
    it("mergeWithDefaults safely populates SAML defaults for existing installations", () => {
      const merged = mergeWithDefaults({ authMode: "password" });
      expect(merged.ssoType).toBe("oidc");
      expect(merged.samlIssuer).toBe("urn:proxyroute:sp");
      expect(merged.samlLoginLabel).toBe("Sign in with SAML SSO");
      expect(merged.samlAttributeEmail).toBe("email");
      expect(merged.samlAttributeName).toBe("name");
    });
  });
});
