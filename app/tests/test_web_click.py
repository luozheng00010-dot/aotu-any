"""使用独立、无界面的 Edge 和临时 HTML，不连接正在使用的店铺或画布。"""
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from DrissionPage import ChromiumOptions, ChromiumPage

SRC = Path(__file__).resolve().parents[1] / 'src'
spec = importlib.util.spec_from_file_location('worker', SRC / 'action-editor-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class StoreFixture:
    url = 'https://fxg.jinritemai.com/ffa/g/create'

    def __init__(self, tab):
        self.tab = tab

    def __getattr__(self, name):
        return getattr(self.tab, name)


class ClickTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        cls.addClassCleanup(tmp.cleanup)
        cls.folder = Path(tmp.name)
        opts = ChromiumOptions(read_file=False).set_browser_path(worker._find_browser('edge'))
        opts.set_tmp_path(str(cls.folder)).auto_port().headless().set_argument('--no-first-run')
        # 所有测试子进程必须使用相同的无界面配置，否则 DrissionPage 会重启浏览器。
        ChromiumOptions().headless().existing_only().save(str(cls.folder / 'dp_configs.ini'))
        cls.page = ChromiumPage(opts)
        cls.addClassCleanup(cls.page.quit)
        fixture = cls.folder / 'click-fixture.html'
        fixture.write_text('<meta charset="utf-8"><title>本地点击验证</title><body></body>', encoding='utf8')
        cls.page.get(fixture.as_uri())
        cls.port = cls.page.browser.address.rsplit(':', 1)[-1]

    def setUp(self):
        worker.WEB_HANDLES['default'] = self.page
        self.enterContext(patch.object(worker, '_web_fail_shot', return_value=''))

    def html(self, markup):
        self.page.run_js('window.n=0; document.body.innerHTML=arguments[0]', markup)

    def click(self, **options):
        return worker.run_web_click({'selector': '#btn', 'timeout': '1', **options})

    def test_click_event_and_result(self):
        self.html('<button id="btn" onclick="window.n++;document.getElementById(\'out\').hidden=false">按钮</button><div id="out" hidden>完成</div>')
        self.assertIn('出现', self.click(verify_click='visible', verify_css='#out'))
        with self.assertRaisesRegex(RuntimeError, '点击前已可见'):
            self.click(verify_click='visible', verify_css='#out')
        self.assertEqual(self.page.run_js('return window.n'), 1)

    def test_confirm_legacy(self):
        self.html('<button onclick="window.n=50">其他</button><button onclick="window.n++;this.remove()"><span>确认信息，继续生成</span></button>')
        worker.WEB_HANDLES['default'] = StoreFixture(self.page)
        self.assertIn('消失', self.click(**{'__elemName__': '文字「确认信息，继续生成」'}))
        self.assertEqual(self.page.run_js('return window.n'), 1)

    def test_no_effect(self):
        self.html('<button onclick="window.n++">确认信息，继续生成</button>')
        worker.WEB_HANDLES['default'] = StoreFixture(self.page)
        with self.assertRaisesRegex(worker.ClickUnconfirmed, '未消失'):
            self.click(**{'__elemName__': '按钮「确认信息，继续生成」'})
        self.assertEqual(self.page.run_js('return window.n'), 1)

    def test_blocked(self):
        for attr, overlay, error in [('disabled', '', '禁用'), ('', '<div style="position:fixed;inset:0"></div>', '遮挡')]:
            self.html(f'<button id="btn" {attr} onclick="window.n++">按钮</button>{overlay}')
            with self.assertRaisesRegex(RuntimeError, error):
                self.click(not_found_ok=True)
            self.assertEqual(self.page.run_js('return window.n'), 0)

    def test_missing_duplicate(self):
        self.html('<button>一</button><button>二</button>')
        with self.assertRaisesRegex(RuntimeError, '2 个可见'):
            self.click(selector='button')
        with self.assertRaisesRegex(RuntimeError, '未找到'):
            self.click()
        self.assertIn('不报错', self.click(not_found_ok=True))

    def test_resume(self):
        self.html('<button id="btn" onclick="window.n++">按钮</button>')
        worker._resume_click_page([{'action':'web_select_page','params':{'keyword':'首页','match_by':'title'}},
                                   {'action':'web_select_page','params':{'keyword':'click-fixture.html','match_by':'url'}}], {})
        self.assertIn('点击事件', self.click())
        self.assertEqual(self.page.run_js('return window.n'), 1)

    def test_url_change(self):
        self.html('<button id="btn" onclick="location.hash=\'success\'">跳转</button>')
        self.assertIn('网址变化', self.click(verify_click='url'))

    def test_worker_does_not_repeat_uncertain_click(self):
        self.html('<button id="btn" onclick="window.n++">下一步</button>')
        flow = {'blocks': [
            {'action': 'web_attach', 'params': {'port': self.port}},
            {'action': 'web_select_page', 'params': {'match_by': 'url', 'keyword': 'click-fixture.html'}},
            {'action': 'web_click', 'params': {'selector': '#btn', 'timeout': '1',
                                                'verify_click': 'gone', '__retries__': '2'}}
        ]}
        path = self.folder / 'test-flow.json'
        path.write_text(json.dumps(flow), encoding='utf8')
        events = []
        with patch.object(sys, 'argv', ['worker', str(path), '', '2']), \
                patch.object(worker, 'emit', events.append), \
                patch.dict(worker.RUNNERS, {'web_attach': lambda p: worker.WEB_HANDLES.update(default=self.page)}):
            self.assertEqual(worker.main(), 1)
        self.assertFalse(any(e['type'] == 'block_retry' for e in events))
        self.assertTrue(any(e['type'] == 'block_result' and not e['ok'] and '未消失' in e['output'] for e in events))
        self.assertEqual(self.page.run_js('return window.n'), 1)

    def test_capture(self):
        self.html('<button id="btn"><span>确认信息，继续生成</span></button>')
        capture = [sys.executable, str(SRC/'action-editor-web-capture.py'), self.port, '']
        failed = subprocess.check_output(capture + ['url','not-a-real-fixture','web_click'], cwd=self.folder, timeout=15)
        event = json.loads(failed)
        self.assertEqual(event['type'], 'web_capture_no_tab')
        tab = next(p for p in event['pages'] if 'click-fixture.html' in p['url'])
        self.page.run_js('''const timer=setInterval(()=>{
          if(window.__aeCaptureInstalled){clearInterval(timer);
            document.querySelector('span').dispatchEvent(new MouseEvent('mousedown',{ctrlKey:true,bubbles:true}));
            setTimeout(()=>{window.__ae_capture_exit=true},300);
          }},100);''')
        raw = subprocess.check_output(capture + ['tab',tab['id'],'web_click'], cwd=self.folder, timeout=15)
        events = [json.loads(line) for line in raw.splitlines()]
        self.assertEqual(events[0]['type'], 'web_capture_ready')
        self.assertEqual(events[1]['type'], 'web_captured')
        self.assertEqual(events[1]['selector'], '#btn')
        for tool in ('probe', 'flash'):
            result = subprocess.check_output([sys.executable, str(SRC/f'action-editor-web-{tool}.py'), self.port,
                                              'css', 'body > button', 'tab', tab['id']], cwd=self.folder, timeout=15)
            self.assertEqual(json.loads(result)['count'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
