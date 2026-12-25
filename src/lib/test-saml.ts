/**
 * A SAML identity provider's metadata for the tests: a signing certificate
 * made once for them (CN=idp.test, valid to 2036; its key was not kept)
 * and a sign-in address.
 */
export const TEST_IDP_CERT =
  "MIIDBzCCAe+gAwIBAgIUKjMvT8Vvs2Sp8xhKfzVqTwbclgkwDQYJKoZIhvcNAQELBQAwEzERMA8GA1UEAwwIaWRwLnRlc3QwHhcNMjYwOTI4MjIwNzAxWhcNMzYwOTI1MjIwNzAxWjATMREwDwYDVQQDDAhpZHAudGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANInuGxg11KdJ41wppOEUGLlFwCFBFgCfXGZj5GJ5nwMN3MqDTZsR8yDiWbdB55E9ecEQWzoFwS15a2iusgJhzAQKLTWPf/G/KjHMJnzb9Ql1rRl8BBtNsDigc7Ipme9E6j7D2X2oNI6xmntONqdUoFqgI0wVPJ732UoXMJvqeOQoGkV6tRwZCntq5Sp8FPj3zsstLJdNXhAUuP+Dop7jsmb7DHC4TX4mC5oaMf/1Vc5X75uZRUDyr7yjeNonq+U3Qbu+XY852ZoEh4bJqwne28CjNQRL1ZvSL9a8oL1rG06owGjX0rHygsJeJyy1yASVLbudv9CxR27hXgAKZ7QGr8CAwEAAaNTMFEwHQYDVR0OBBYEFFqiKgh/mFZ/I+edIwHNdamDYZCMMB8GA1UdIwQYMBaAFFqiKgh/mFZ/I+edIwHNdamDYZCMMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAI+zL39Xhqmq0q8c5M7tp1Ht5PM5rDHmkICQg8jDCffgrve6qUrJt22cGsonx14MdpDvMSJqL+ysZXM/6LMPS/UQGFkY32oq3WLKPQVXgEHjPxQgYTN4Z1a1ZlMeeicP9MKxd/26I86YODbTjpXPJLWHUzBp/h4xMos9Uk/FwzRl3LnfEFF9T//GUahvePjF3g5Vj3nBmtqMMihafqLsuYvJY9OYX5Auk+0HAVE2FeZGb6t7seBxHUxC3Fa1puPd3J1yhCN38cXvFibeDBCawnAlpruUF0cXq7DaAeWnoAv3qB0P02OQF1efsF3LzzDGLNSR40CjhBbFX7qhizKmwrM=";

export function testIdpMetadata(
  entityId = "https://idp.test/saml",
  ssoUrl = "https://idp.test/saml/sso",
): string {
  return `<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${entityId}">
  <md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${TEST_IDP_CERT}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${ssoUrl}"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${ssoUrl}"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;
}
