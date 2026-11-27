"""Create credentials and the isolated HAIP realm on the deployment host."""
import base64
import json
import os
from pathlib import Path
import secrets
import sys

state = Path(sys.argv[1]).resolve()
state.mkdir(mode=0o700, parents=True, exist_ok=True)
if state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
    raise SystemExit('State directory must be private and owned by the caller')
env_file = state / 'compose.env'
realm_file = state / 'haip-realm.json'
login_file = state / 'staff-login.json'
existing = [p for p in (env_file, realm_file, login_file) if p.exists()]
if existing:
    if len(existing) != 3:
        raise SystemExit('Incomplete HAIP deployment state')
    sys.exit(0)

public_root = 'https://rong.agoralab.co/hotel/'
source = Path(__file__).resolve().parents[2] / 'keycloak' / 'haip-realm.json'
realm = json.loads(source.read_text())
staff = {'username': 'hotel-admin', 'password': secrets.token_urlsafe(32)}
# Match the example administrator seeded in HAIP's local permissions tables.
realm['users'] = [{
    'username': staff['username'], 'email': 'admin@telivitygrand.com',
    'firstName': 'Hotel', 'lastName': 'Admin', 'emailVerified': True,
    'enabled': True, 'realmRoles': ['admin'],
    'credentials': [{'type': 'password', 'value': staff['password'], 'temporary': False}],
}]
realm['registrationAllowed'] = False
realm['sslRequired'] = 'external'
realm['bruteForceProtected'] = True
realm['clients'] = [client for client in realm['clients'] if client['clientId'] in ('haip-dashboard', 'haip-api')]
for client in realm['clients']:
    client['directAccessGrantsEnabled'] = False
    client['serviceAccountsEnabled'] = False
    client.pop('secret', None)
    if client['clientId'] == 'haip-dashboard':
        client['redirectUris'] = [public_root + '*']
        client['webOrigins'] = ['https://rong.agoralab.co']
        client.setdefault('attributes', {})['post.logout.redirect.uris'] = public_root + '*'
        client['protocolMappers'] = [{
            'name': 'HAIP API audience', 'protocol': 'openid-connect',
            'protocolMapper': 'oidc-audience-mapper',
            'config': {
                'included.client.audience': 'haip-api',
                'access.token.claim': 'true', 'id.token.claim': 'false',
            },
        }]
def write_private(path, contents, mode):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode), 'w') as handle:
        handle.write(contents)

write_private(login_file, json.dumps(staff) + '\n', 0o600)
# Keycloak runs as uid 1000. The containing host directory is mode 0700.
write_private(realm_file, json.dumps(realm) + '\n', 0o644)
write_private(env_file, '\n'.join([
    f'HOTEL_STATE_DIR={state}',
    f'HOTEL_DB_PASSWORD={secrets.token_hex(24)}',
    f'HOTEL_KEYCLOAK_OPERATOR_PASSWORD={secrets.token_urlsafe(32)}',
    'HOTEL_ID_ENCRYPTION_KEY=' + base64.b64encode(secrets.token_bytes(32)).decode(),
]) + '\n', 0o600)
