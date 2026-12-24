/**
 * Self-made certificates for tests against a local TLS server. The keys guard
 * nothing: no program trusts these certificates unless a test tells it to.
 * Made with `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1
 * -pkeyopt ec_param_enc:named_curve -nodes -days 36500`.
 */

/** Names `localhost` and `127.0.0.1`. */
export const LOCALHOST_CERTIFICATE = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgaeMrd1t53tooQLEn
m4EzwUEi8xEUQx8kodnyRcgJYSyhRANCAARh4f1d0RY5glcp4RcJHaDCppREDS/J
7Q4NbVQCPlJSh51SRfkZxdDNR2T9gENUJO7xyLNunhyAnkTjt9e6RBUi
-----END PRIVATE KEY-----
`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBPTCB5aADAgECAgkAse8ILEtv3d0wCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
bG9jYWxob3N0MCAXDTI2MTIyNDIwNDE1MloYDzIxMjYxMTMwMjA0MTUyWjAUMRIw
EAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARh4f1d
0RY5glcp4RcJHaDCppREDS/J7Q4NbVQCPlJSh51SRfkZxdDNR2T9gENUJO7xyLNu
nhyAnkTjt9e6RBUiox4wHDAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYI
KoZIzj0EAwIDRwAwRAIgU6xdaJH/bdbVBCVaWhd+4wKTu60Db0ZaqcjmImU30usC
ICu5V36EjcMStQVbSOWUfK9K6WJPy3M3VmjwG25IOjIb
-----END CERTIFICATE-----
`,
}

/** Names `other.test`, so it is wrong for any local server. */
export const OTHER_HOST_CERTIFICATE = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg+pwlB02nT1z/6PKl
imTAmHZ7CtLbN7M1G41FsREEO3OhRANCAASn2AEOZxg3akJdymtI7FA83ZLLSAKz
tfpgLaeoR0eqdX1KWQ04OwRoSGMombH1LgQx8V/GlHyHJzS3orll5VUE
-----END PRIVATE KEY-----
`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBPDCB4qADAgECAgkA4EFiObcu89AwCgYIKoZIzj0EAwIwFTETMBEGA1UEAwwK
b3RoZXIudGVzdDAgFw0yNjEyMjQyMDQzMTdaGA8yMTI2MTEzMDIwNDMxN1owFTET
MBEGA1UEAwwKb3RoZXIudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABKfY
AQ5nGDdqQl3Ka0jsUDzdkstIArO1+mAtp6hHR6p1fUpZDTg7BGhIYyiZsfUuBDHx
X8aUfIcnNLeiuWXlVQSjGTAXMBUGA1UdEQQOMAyCCm90aGVyLnRlc3QwCgYIKoZI
zj0EAwIDSQAwRgIhALn9rKSLaxawVtux6w6N6wfs1idmkeMlwfA8Uk2VZECgAiEA
ogqPGAIWGXb6Q2tawfhx8ta8SZGDV++SYyJp1ozRxDo=
-----END CERTIFICATE-----
`,
}
