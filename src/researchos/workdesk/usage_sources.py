"""Resolve API usage against immutable receipt identities, never the current binding."""
import re

from .api_credit import binding_id, key_catalog, provider_name
from .partner_usage import catalog


def receipt_key(provider, identity, version, source=None):
    """Do not attribute an old request by account, vendor, key label, or inferred model."""
    if not provider:
        return None
    evidence = {'version': version if isinstance(version, str) else None, 'source': source}
    recorded = binding_id(provider, evidence)
    if identity and recorded and identity != recorded:
        return None
    return identity if isinstance(identity, str) and identity else recorded


class UsageSources:
    def __init__(self, db, api_provider='all', api_key_id='all'):
        self.provider = api_provider
        self.key = api_key_id
        self.filtered = api_provider != 'all' or api_key_id != 'all'
        self.providers = {row['id']: provider_name(row['id']) for row in catalog()[1]}
        if api_provider != 'all' and api_provider not in self.providers:
            raise ValueError('请选择已有的 API 厂商。')
        # A concurrent removal or a stale filter cannot silently broaden a query.
        if api_key_id not in ('all', 'unknown') and not re.fullmatch(r'key-[0-9a-f]{32}', api_key_id):
            raise ValueError('请选择已有的 API 密钥。')
        self.keys = {k['id']: dict(id=k['id'], provider=k['provider'], name=k['name'],
                                  deleted=bool(k.get('deleted')))
                     for k in key_catalog(db) if k.get('provider') in self.providers}

    def options(self):
        return {'api_provider': self.provider, 'api_key_id': self.key,
                'providers': [{'id': k, 'name': v} for k, v in self.providers.items()],
                'keys': sorted(self.keys.values(), key=lambda k: (k['provider'], k['deleted'], k['name'], k['id']))}

    def include(self, row):
        provider = row.get('api_provider')
        if not provider:
            return not self.filtered
        if self.provider != 'all' and provider != self.provider:
            return False
        entry = self.keys.get(row.get('api_key_id'))
        if entry and entry['provider'] != provider:
            entry = None
        identity = entry['id'] if entry else 'unknown'
        if self.key != 'all' and identity != self.key:
            return False
        row.update(api_provider_name=self.providers.get(provider, provider),
                   api_key_id=entry['id'] if entry else None,
                   api_key_name=entry['name'] if entry else None,
                   api_key_deleted=bool(entry and entry['deleted']))
        return True
