import datetime as dt
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest import mock
import zlib

from production_prefix_cache import collect_prefix_cache
from test7_request_analysis import collect_request_analysis
from test7_console_observations import copy_cache_logs, copy_native_image, collect_native_workspace, native_reader, NATIVE_PATH

NOW = dt.datetime(2026, 12, 2, 10, tzinfo=dt.timezone.utc)
START = NOW.timestamp() - 100


def reply(metric='quick_reply', **extra):
    return dict({'v': 1, 'event': 'reply_ttft', 'metric': metric,
                 'status': 'observed', 'message_hash': 'a'*64, 'session_hash': 'b'*64,
                 'run_hash': 'c'*64, 'start_t': START, 't': START+3,
                 'sample_unit': 'user_input' if metric == 'quick_reply' else 'bee_run',
                 'ttft_ms': 3000, 'build_version': '19a5ad43543e', 'prompt': 'SECRET'}, **extra)


class Observations(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def write(self, workspace, stream, rows):
        path = self.root/workspace/'workswarm'/f'{stream}-2026-12-02.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('\n'.join(json.dumps(r) for r in rows), encoding='utf-8')

    def collect(self, names=('w',), **extra):
        return collect_request_analysis(names, lambda n,p:self.root/n/p, now=NOW, **extra)

    def test_dedup_keeps_populations_and_workspace_identities_separate(self):
        start = reply(event='reply_start')
        rows = [start, reply(), reply(), reply('normal_reply_bee')]
        self.write('w', 'reply-ttft', rows)
        self.write('other', 'reply-ttft', rows)
        data = self.collect(('w','other'))
        self.assertEqual(len(data['rows']),4)
        self.assertEqual(len({r['id'] for r in data['rows']}),4)
        for row in data['rows']:
            self.assertEqual(row['latency_ms'], 3000 if row['kind']=='input' else None)
            self.assertEqual(row['status'], 'observed' if row['kind']=='input' else 'incomplete')
        self.assertNotIn('SECRET',json.dumps(data))
        self.assertNotIn('a'*64,json.dumps(data))

    def test_final_and_first_join_on_run_with_explicit_mixed_version(self):
        self.write('w','reply-ttft',[reply('normal_reply_bee', build_version='old'),
            reply('final_reply', ttft_ms=8000, t=START+8), reply('final_reply',ttft_ms=8000,t=START+8)])
        row=self.collect()['rows'][0]
        self.assertEqual(row['latency_ms'],8000)
        self.assertEqual(len(row['phases']),2)
        self.assertEqual(row['build_version'],'mixed')
        self.assertEqual(row['build_versions'],['19a5ad43543e','old'])

    def test_invalid_future_population_and_wrong_stream_are_not_samples(self):
        self.write('w','reply-ttft',[reply(t=NOW.timestamp()+1),reply(ttft_ms=True),
            reply(sample_unit='rpc_attempt'),reply(session_hash='private'),reply(build_version='bad<script>')])
        self.write('w','product-turns',[reply()])
        data=self.collect()
        self.assertEqual(len(data['rows']),1)
        self.assertEqual(data['rows'][0]['build_version'],'unknown')
        self.assertEqual(data['coverage']['invalid_records'],5)

    def test_row_limit_discloses_omissions(self):
        self.write('w','reply-ttft',[reply(message_hash=f'{i:064x}') for i in range(3)])
        data=self.collect(max_rows=2)
        self.assertEqual(len(data['rows']),2)
        self.assertEqual(data['omitted_records'],1)

    def test_cache_reads_root_and_bee_specific_logs_without_legacy_fallback(self):
        body=json.dumps({'schema':'digitalmate/beebou-prefix-cache@1','at_ms':int(START*1000),
             'call_id':'c'*32,'session_key':'PRIVATE','model':'test/model',
             'input_tokens':2048,'cache_read_tokens':1536}).encode()+b'\n'
        class API:
            paths=[]
            def listing(self,_query,path):
                self.paths.append(path)
                return [{'name':'beebou-prefix-cache.jsonl','type':'file','size':len(body)}] if path=='' else []
            def download(self,_query,path,_limit):
                self.paths.append(path)
                return body
        api=API();copy_cache_logs(api,{},self.root/'w')
        result=collect_prefix_cache(['w'],lambda n,p:self.root/n/p,now=NOW)
        self.assertIn('',api.paths)
        self.assertFalse(any(p.startswith('workswarm/') for p in api.paths))
        self.assertEqual(result['coverage']['beebou']['with_calls'],1)
        self.assertEqual(result['coverage']['bees']['with_calls'],0)
        self.assertNotIn('PRIVATE',json.dumps(result))

    def native_api(self, *, running=False, orphan=False, start=START):
        filename='a'*64+'.sqlite3'
        db=self.root/'fixture.sqlite3'
        with sqlite3.connect(db) as con:
            con.executescript('''CREATE TABLE trajectory_current_records(trace_id TEXT,span_id TEXT,parent_span_id TEXT,
                request_id TEXT,lifecycle TEXT,start_time_unix_nano INTEGER,end_time_unix_nano INTEGER,has_error INTEGER,raw_json BLOB);
                CREATE TABLE otlp_span_records(trace_id TEXT,span_id TEXT,raw_json BLOB,PRIMARY KEY(trace_id,span_id));''')
            raw=zlib.compress(json.dumps({'resourceSpans':[{'scopeSpans':[{'spans':[{'name':'chat SECRET','content':'PRIVATE'}]}]}]}).encode())
            for i in range(2):
                con.execute('INSERT INTO trajectory_current_records VALUES(?,?,?,?,?,?,?,?,?)',
                    ('c'*32,f'{i+1:016x}',None if i==0 else ('f'*16 if orphan else f'{1:016x}'),
                     'digitalmate-PRIVATE','running' if running and i else 'final',int((start+i)*1e9),int((start+5)*1e9),0,raw))
        con.close()
        body=db.read_bytes()
        class API:
            def listing(self,_query,path):
                if path==NATIVE_PATH:return [{'name':'aa','type':'directory'}]
                return [{'name':filename,'type':'file','size':len(body),'modified_at':'stable'}]
            def download(self,_query,_path,_limit):return body
        return API(),filename

    def native(self, api, **budget):
        return collect_native_workspace(api,{},'w',self.root/'w',now=NOW,reader=native_reader(),
            budget={'databases':0,'bytes':1000000,'deadline':time.monotonic()+30,**budget})

    def test_native_projection_removes_content_and_requires_exact_version_link(self):
        api,_=self.native_api()
        self.write('w','product-turns',[{'event':'product_turn','build_version':'19a5ad43543e',
              'request_hashes':[hashlib.sha256(b'digitalmate-PRIVATE').hexdigest()]}])
        data=self.native(api)
        self.assertEqual(data['read'],1)
        row=data['rows'][0]
        self.assertEqual(row['latency_ms'],5000)
        self.assertEqual(row['build_version'],'19a5ad43543e')
        self.assertEqual(len(row['phases']),2)
        self.assertNotRegex(json.dumps(data),'SECRET|PRIVATE|digitalmate-PRIVATE')

    def test_native_unfinished_tree_has_no_completed_latency(self):
        api,_=self.native_api(running=True)
        row=self.native(api)['rows'][0]
        self.assertEqual(row['status'],'incomplete')
        self.assertIsNone(row['latency_ms'])
        self.assertEqual(row['build_version'],'unknown')

    def test_native_orphan_tree_has_no_completed_latency(self):
        api,_=self.native_api(orphan=True)
        self.assertIsNone(self.native(api)['rows'][0]['latency_ms'])

    def test_native_live_cutoff_is_after_copy_but_explicit_asof_stays_fixed(self):
        api,_=self.native_api(start=NOW.timestamp()-1)
        original=dt.datetime
        class Clock(original):
            @classmethod
            def now(cls,tz=None):return NOW+dt.timedelta(seconds=10)
        with mock.patch('test7_console_observations.dt.datetime',Clock):
            result=collect_native_workspace(api,{},'w',self.root/'live',now=None,reader=native_reader(),
                budget={'databases':0,'bytes':1000000,'deadline':time.monotonic()+30})
        self.assertEqual(result['rows'][0]['latency_ms'],5000)
        self.assertEqual(result['rows'][0]['status'],'observed')
        self.assertIsNone(self.native(api)['rows'][0]['latency_ms'])
        class EarlierClock(original):
            @classmethod
            def now(cls,tz=None):return NOW+dt.timedelta(seconds=2)
        with mock.patch('test7_console_observations.dt.datetime',EarlierClock):
            future=collect_native_workspace(api,{},'w',self.root/'future',now=None,reader=native_reader(),
                budget={'databases':0,'bytes':1000000,'deadline':time.monotonic()+30})
        self.assertIsNone(future['rows'][0]['latency_ms'])

    def test_native_changed_copy_and_budget_are_explicit(self):
        api,filename=self.native_api()
        original=api.download
        calls=0
        def changed(*args):
            nonlocal calls
            calls+=1
            body=original(*args)
            return body if calls==1 else body[:-1]+b'!'
        api.download=changed
        with self.assertRaisesRegex(ValueError,'changed'):
            copy_native_image(api,{},NATIVE_PATH+'/aa',filename,self.root/'copy',1000000)
        data=self.native(api,databases=128)
        self.assertEqual(data['omitted_databases'],1)
        self.assertEqual(data['rows'],[])


if __name__ == '__main__':unittest.main()
