import copy, importlib.util, io, json, os, unittest
from pathlib import Path
from unittest.mock import patch

PATH = os.environ.get('MUSE_TEST_ROUTER', str(Path(__file__).with_name('router.py')))
spec = importlib.util.spec_from_file_location('muse_test_router', PATH)
r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)


def response(rid, status='completed', text='ok', **kwargs):
    obj = {'id':rid, 'status':status, 'output':[{'type':'message','content':[{'type':'output_text','text':text}]}],
           'usage':{'input_tokens':1,'output_tokens':2,'total_tokens':3}}
    if status == 'incomplete': obj['incomplete_details'] = {'reason':'max_output_tokens'}
    obj.update(kwargs)
    return obj


def events(*items):
    return io.BytesIO(b''.join(b'data: '+json.dumps(ev).encode()+b'\n\n' for ev in items))


class Handler(r.MuseHandler):
    def __init__(self, streams):
        self.streams = iter(streams); self.payloads = []; self.wfile = io.BytesIO()
    def _open_stream(self, payload):
        self.payloads.append(copy.deepcopy(payload))
        result = next(self.streams)
        if isinstance(result, Exception): raise result
        return result if isinstance(result, tuple) else (result, None)
    def _sse_headers(self): pass


def wire(handler):
    raw = handler.wfile.getvalue().decode()
    return raw, [json.loads(x[6:]) for x in raw.splitlines() if x.startswith('data: ') and x != 'data: [DONE]']


class MuseCompletionTests(unittest.TestCase):
    def test_full_tool_manifest_not_silently_truncated(self):
        names = ['shell_execute','file_read','file_write','file_edit','browser_use','subagent_task',
                 'memory_write','memory_get','user_ask','read_image','lookup_repair_marker','read_file']
        tools = [{'type':'function','function':{'name':n}} for n in names]
        out = r.chat_to_responses({'tools':tools})['tools']
        self.assertEqual([x['name'] for x in out], [r._rename_tool(n) for n in names])
        self.assertEqual(len(r.sanitize_tools(tools+tools)), len(names))

    def test_named_tool_choice_is_responses_shape_and_renamed(self):
        out = r.chat_to_responses({'tools':[{'type':'function','function':{'name':'read_file'}}],
            'tool_choice':{'type':'function','function':{'name':'read_file'}}})
        self.assertEqual(out['tool_choice'], {'type':'function','name':'client_read_file'})

    def test_undeclared_forced_tool_rejected(self):
        with self.assertRaises(ValueError):
            r.chat_to_responses({'tools':[{'type':'function','function':{'name':'exists'}}],
                'tool_choice':{'type':'function','function':{'name':'missing'}}})

    def test_nonstream_uses_latest_continuation_id(self):
        seq = [response('r1','incomplete','A'),response('r2','incomplete','B'),response('r3',text='C')]
        with patch.object(r,'_call_upstream_with_retry',side_effect=[(200,x) for x in seq]) as call:
            status, obj = r._upstream_with_continuation({'input':'start'})
        self.assertEqual([c.args[2].get('previous_response_id') for c in call.call_args_list], [None,'r1','r2'])
        self.assertEqual(status,200); self.assertEqual(obj['id'],'r1')
        self.assertEqual(r.responses_to_chat(obj,'m')['choices'][0]['message']['content'],'ABC')
        self.assertEqual(obj['usage']['total_tokens'],9)

    def test_nonstream_continuation_http_error_not_disguised(self):
        err = {'error':{'message':'rate limit'}}
        with patch.object(r,'_call_upstream_with_retry',side_effect=[(200,response('r1','incomplete')),(429,err)]):
            status, obj = r._upstream_with_continuation({})
        self.assertEqual((status,obj),(429,err))

    def test_failed_or_unknown_response_not_stop(self):
        for obj in [response('r',status='failed'), {}, {'status':'completed','error':{'message':'failed'}}]:
            with self.subTest(obj=obj), self.assertRaises((ValueError,RuntimeError)):
                r.responses_to_chat(obj,'m')

    def test_failed_continuation_not_stop(self):
        with patch.object(r,'_call_upstream_with_retry',side_effect=[(200,response('r1','incomplete')),(200,response('r2','failed'))]):
            with self.assertRaises((ValueError,RuntimeError)):
                r._upstream_with_continuation({})

    def test_incomplete_tool_is_not_executable(self):
        obj = response('r','incomplete',text='')
        obj['output'] = [{'type':'function_call','call_id':'c','name':'read_file','arguments':'{"path":'}]
        out = r.responses_to_chat(obj,'m')['choices'][0]
        self.assertEqual(out['finish_reason'],'length')
        self.assertFalse(out['message'].get('tool_calls'))

    def test_content_filter_is_not_length_or_stop(self):
        self.assertEqual(r._response_finish(response('r','incomplete',incomplete_details={'reason':'content_filter'})), 'content_filter')

    def test_no_space_and_multiline_sse(self):
        data = b': heartbeat\r\ndata:{"type":\r\ndata: "response.completed", "response":{"status":"completed"}}\r\n\r\n'
        self.assertEqual(list(r.MuseHandler._iter_sse(io.BytesIO(data)))[0]['type'],'response.completed')

    def test_stream_terminal_finishes_without_waiting_for_eof(self):
        class NoEOF:
            def __init__(self): self.lines=iter(events({'type':'response.completed','response':response('r')}).getvalue().splitlines(keepends=True))
            def readline(self, *args):
                try: return next(self.lines)
                except StopIteration: raise TimeoutError('kept open after completed')
            def close(self): pass
        h = Handler([NoEOF()]); h._stream_chat({},'m')
        raw, out = wire(h)
        self.assertIn('data: [DONE]',raw)
        self.assertEqual(out[-1]['choices'][0]['finish_reason'],'stop')

    def test_stream_id_stable_across_segments(self):
        h = Handler([events({'type':'response.created','response':{'id':'r1'}},
                    {'type':'response.output_text.delta','delta':'A'},
                    {'type':'response.incomplete','response':response('r1','incomplete')}),
                     events({'type':'response.created','response':{'id':'r2'}},
                    {'type':'response.output_text.delta','delta':'B'},
                    {'type':'response.completed','response':response('r2')})])
        h._stream_chat({},'m'); raw, out = wire(h)
        self.assertEqual(len({o['id'] for o in out}),1)
        self.assertEqual([p.get('previous_response_id') for p in h.payloads],[None,'r1'])
        self.assertEqual(raw.count('[DONE]'),1)

    def test_stream_eof_not_false_success(self):
        h = Handler([events({'type':'response.output_text.delta','delta':'partial'})])
        h._stream_chat({},'m'); raw, out = wire(h)
        self.assertIn('error',out[-1]); self.assertNotIn('[DONE]',raw)

    def test_raw_responses_eof_not_false_success(self):
        h = Handler([events({'type':'response.output_text.delta','delta':'partial'})])
        h._pipe_responses_stream({}); raw,out = wire(h)
        self.assertIn('error',out[-1]); self.assertNotIn('[DONE]',raw)

    def test_stream_failed_even_if_status_missing(self):
        h = Handler([events({'type':'response.failed','response':{'error':{'message':'failed'}}})])
        h._stream_chat({},'m'); raw,out = wire(h)
        self.assertIn('error',out[-1]); self.assertNotIn('[DONE]',raw)

    def test_stream_incomplete_tool_not_dispatched(self):
        fc = {'type':'function_call','call_id':'c','name':'client_read_file','arguments':'{"p":'}
        obj=response('r','incomplete',output=[fc])
        h=Handler([events({'type':'response.output_item.done','item':fc},{'type':'response.incomplete','response':obj})])
        h._stream_chat({},'m'); raw,out=wire(h)
        self.assertFalse(any(c['delta'].get('tool_calls') for e in out for c in e.get('choices',[])))
        self.assertEqual(out[-1]['choices'][0]['finish_reason'],'length')
        self.assertEqual(len(h.payloads),1)

    def test_terminal_only_tool_is_not_lost(self):
        fc={'type':'function_call','call_id':'c','name':'client_read_file','arguments':'{}'}
        h=Handler([events({'type':'response.completed','response':response('r',output=[fc])})])
        h._stream_chat({},'m'); _,out=wire(h)
        calls=[c['delta']['tool_calls'] for e in out for c in e.get('choices',[]) if c['delta'].get('tool_calls')]
        self.assertEqual(calls[0][0]['function']['name'],'read_file')
        self.assertEqual(out[-1]['choices'][0]['finish_reason'],'tool_calls')

    def test_legitimate_client_prefix_is_preserved(self):
        self.assertEqual(r._restore_tool('client_search'), 'client_search')
        with self.assertRaises(ValueError):
            r.sanitize_tools([{'name':'read_file'}, {'name':'client_read_file'}])

    def test_refusal_preserved_without_executable_tools(self):
        refusal={'type':'message','content':[{'type':'refusal','refusal':'Cannot comply.'}]}
        fc={'type':'function_call','call_id':'c','name':'x','arguments':'{}'}
        obj=response('r',output=[refusal,fc])
        msg=r.responses_to_chat(obj,'m')['choices'][0]['message']
        self.assertEqual(msg['refusal'],'Cannot comply.'); self.assertNotIn('tool_calls',msg)
        h=Handler([events({'type':'response.refusal.delta','delta':'Cannot comply.'},
                         {'type':'response.completed','response':obj})])
        h._stream_chat({},'m'); _,out=wire(h)
        self.assertFalse(any(c['delta'].get('tool_calls') for e in out for c in e.get('choices',[])))
        self.assertEqual(''.join(c['delta'].get('refusal','') for e in out for c in e.get('choices',[])), 'Cannot comply.')

    def test_stream_continuation_http_error_is_error(self):
        h=Handler([events({'type':'response.incomplete','response':response('r','incomplete')}),
                   (None,(429,{'error':{'message':'rate limit'}}))])
        h._stream_chat({},'m'); raw,out=wire(h)
        self.assertIn('error',out[-1]); self.assertNotIn('[DONE]',raw)

    def test_malformed_sse_fails_instead_of_dropping(self):
        with self.assertRaises(ValueError):
            list(r.MuseHandler._iter_sse(io.BytesIO(b'data: not-json\n\n')))

    def test_maximum_continuations_remains_bounded(self):
        with patch.object(r,'MAX_CONTINUATIONS',3), patch.object(r,'_call_upstream_with_retry',
                side_effect=[(200,response('r'+str(i),'incomplete')) for i in range(4)]) as call:
            _, obj=r._upstream_with_continuation({})
        self.assertEqual(call.call_count,4); self.assertEqual(r._response_finish(obj),'length')

if __name__ == '__main__': unittest.main()
