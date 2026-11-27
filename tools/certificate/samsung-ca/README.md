# Samsung TV developer CA certificates

Issuers of Samsung TV developer certificates. They are added to the PKCS#12 keystores, because Samsung's
service answers with the leaf certificate only.

| File | Subject | SHA-256 |
|---|---|---|
| `vd_tizen_dev_author_ca.cer` | Samsung VD Author CA (valid until 2040) | `50:79:19:6A:1C:32:87:2A:8B:CE:74:52:3F:C1:2A:D3:55:7E:2D:87:C5:6F:AF:BA:7C:6D:09:DC:ED:13:B7:10` |
| `vd_tizen_dev_public2.crt` | VD DEVELOPER Public CA Class (valid until 2029) | `BF:18:85:9E:B0:24:CC:1D:63:F0:08:DC:DD:D6:43:07:7B:0D:E5:3E:95:8F:35:99:3F:F0:08:8D:1A:1D:31:AE` |

Source: [Samsung/tizen-agent-skills](https://github.com/Samsung/tizen-agent-skills)
`tizen-sdk-skills/common/assets/samsung-tv-ca/` at commit `e0df053c4058de822c3c9d9c0dd957012b37852b`,
Copyright Samsung Electronics Co., Ltd., licensed under the Apache License 2.0.
The same certificates ship with Tizen Studio.
