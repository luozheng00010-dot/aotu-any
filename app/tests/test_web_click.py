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

    def test_douyin_attributes(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <input id="title" value="旧标题"><button onclick="window.n++">发布</button>
          <div id="douyin_newProductFormat"><a onclick="document.getElementById('extra').hidden=false">展开</a>
          <div id="extra" hidden></div></div></div></div>
          <button onclick="window.n++">确认</button><div class="ant-popover" hidden>设置面料材质
          <input placeholder="请输入面料材质"><button>确 认</button></div>''')
        self.page.run_js('''const extra=document.getElementById('extra');
          function row(key,html) {
            const r=document.createElement('div');r.className='ant-form-item';
            r.innerHTML=`<span class="categoryPropertyContainer"><span>${key}</span></span>`+html;
            extra.append(r);return r;
          }
          const fabric=row('面料材质','<button>智能填写</button>');
          const pop=document.querySelector('.ant-popover');fabric.querySelector('button').onclick=()=>pop.hidden=false;
          pop.querySelector('button').onclick=()=>{if(pop.querySelector('input').value==='100%锦纶'){
            pop.hidden=true;fabric.insertAdjacentHTML('beforeend','<span class="ant-select-selection-item">锦纶</span><input class="ant-input" value="100">')}};
          for(const k of ['货号','里料材质成分含量','上市时间'])row(k,`<input id="${k}" class="ant-input" value="原值">`);
          for(const [k,v,multi] of [['款式','V型',false],['功能','透气',true],['成分','59%-69%（含）',false]]){
            const r=row(k,`<div class="ant-select ${multi?'ant-select-multiple':''}"><div class="ant-select-selector"><input type="search" role="combobox" aria-controls="${k}"></div></div>`);
            const s=r.querySelector('.ant-select'),i=s.querySelector('input');
            const menu=document.createElement('div');menu.className='ant-select-dropdown';menu.hidden=true;
            menu.innerHTML=`<div id="${k}"></div><div class="ant-select-item-option">${v}其他</div><div class="ant-select-item-option">${v}</div>`;
            document.body.append(menu);i.parentNode.onmousedown=()=>{menu.hidden=false;i.setAttribute('aria-expanded','true')};
            menu.onclick=e=>{s.insertAdjacentHTML('beforeend',`<span class="ant-select-selection-item">${e.target.textContent}</span>`);menu.hidden=true;i.setAttribute('aria-expanded','false')};
          }''')
        data = {'面料材质':'100%锦纶','款式':'V型','货号':'A-01','里料材质成分含量':'90%棉',
                '其他属性':{'功能':'透气','成分':'59%-69%(含)'}}
        for key in data:
            worker.run_jst_attribute({'_attributes':data, '_attribute':key, 'timeout':'2'})
        self.assertEqual(self.page.run_js('return [window.n,...["title","货号","里料材质成分含量","上市时间"].map(k=>document.getElementById(k).value)]'),
                         [0, '旧标题', 'A-01', '90%棉', '原值'])
        with self.assertRaisesRegex(RuntimeError, '未找到精确选项'):
            worker.run_jst_attribute({'_attributes':{'款式':'不存在'}, '_attribute':'款式','timeout':'1'})
        self.assertEqual(self.page.run_js('return window.n'), 0)

    def test_other_attributes_create_or_skip(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"></div></div></div>
          <button onclick="window.n++">确定</button><a onclick="window.n++">+ 新建图案</a>''')
        self.page.run_js('''window.created=[];const root=document.getElementById('douyin_newProductFormat');
          for(const field of ['是否有钢圈','图案','功能','产地','款式']) {
            const row=document.createElement('div');row.className='ant-form-item';root.append(row);
            row.innerHTML=`<span class="categoryPropertyContainer">${field}</span><div class="ant-select">
              <div class="ant-select-selector"><input role="combobox" type="search" aria-controls="${field}"></div>
              <span class="ant-select-selection-item">原值</span></div>`;
            const input=row.querySelector('input'), label=row.querySelector('.ant-select-selection-item');
            const menu=document.createElement('div');menu.className='ant-select-dropdown';menu.hidden=true;
            document.body.append(menu);menu.innerHTML=`<div id="${field}"></div><div class="ant-select-item-option">${field==='产地'?'中国大陆':'软钢圈'}</div>`;
            function show(open){menu.hidden=!open;input.setAttribute('aria-expanded',String(open))}
            input.parentNode.onmousedown=()=>show(menu.hidden);
            menu.onclick=e=>{if(e.target.classList.contains('ant-select-item-option')){label.textContent=e.target.textContent;show(false)}};
            if(field==='图案'){input.oninput=()=>menu.querySelector('[id]')?.remove();continue}
            const link=document.createElement('a');link.textContent='+ 新建'+field;menu.append(link);
            link.onclick=()=>{window.created.push(field);link.remove();
              const box=document.createElement('div');menu.append(box);box.innerHTML='<input type="text"><button>确 定</button>';
              box.querySelector('button').onclick=()=>{const v=box.querySelector('input').value;box.remove();
                if(field==='功能'){label.textContent=v;show(false)}else{
                  const option=document.createElement('div');option.className='ant-select-item-option';option.textContent=v;menu.append(option)}
              };
            };
          }''')
        data = {'其他属性':{'是否有钢圈':'无钢圈','图案':'几何图案','功能':'透气','产地':'中国大陆'}}
        with patch.object(worker,'emit'):
            result = worker.run_jst_attribute({'_attributes':data,'_attribute':'其他属性','timeout':'4'})
        self.assertIn('已新建',result)
        self.assertIn('图案：几何图案',result)
        self.assertIn('已跳过',result)
        self.assertEqual(self.page.run_js('return [...document.querySelectorAll(".ant-select-selection-item")].map(e=>e.textContent)'),
                         ['无钢圈','原值','透气','中国大陆','原值'])
        with self.assertRaisesRegex(RuntimeError, '未找到精确选项'):
            worker.run_jst_attribute({'_attributes':{'款式':'V型'},'_attribute':'款式','timeout':'1'})
        self.assertEqual(self.page.run_js('return window.created'), ['是否有钢圈','功能'])
        self.assertEqual(self.page.run_js('return window.n'),0)

    def test_other_attributes_inline_check_and_failed_creation(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"></div></div></div>
          <div class="dropdown-options-and-add-input-index-addBtn" onclick="window.n++">其他对钩</div>
          <button onclick="window.n++">确定</button><button onclick="window.n++">发布</button>''')
        self.page.run_js('''window.events=[];
          for(const field of ['是否有钢圈','功能','图案','风格','产地']) {
            const row=document.createElement('div');row.className='ant-form-item';
            document.getElementById('douyin_newProductFormat').append(row);
            row.innerHTML=`<span class="categoryPropertyContainer">${field}</span><div class="ant-select">
              <div class="ant-select-selector"><input readonly role="combobox" aria-controls="${field}"></div>
              <span class="ant-select-selection-item">原值</span></div>`;
            const input=row.querySelector('input'), label=row.querySelector('.ant-select-selection-item');
            const menu=document.createElement('div');menu.className='ant-select-dropdown';menu.hidden=true;
            document.body.append(menu);menu.innerHTML=`<div id="${field}"></div><div class="ant-select-item-option">${field==='产地'?'中国大陆':'软钢圈'}</div>`;
            function show(open){menu.hidden=!open;input.setAttribute('aria-expanded',String(open))}
            input.parentNode.onmousedown=()=>show(menu.hidden);
            menu.querySelector('.ant-select-item-option').onclick=e=>{label.textContent=e.target.textContent;show(false)};
            const box=document.createElement('div');menu.append(box);
            box.className='ant-space x-dropdown-options-and-add-input-index-space';
            box.innerHTML=`<a>+ 新建${field}</a>`;
            function edit(){
              box.innerHTML=`<div><input type="text" placeholder="请输入自定义属性"></div>
                <div><div class="x-dropdown-options-and-add-input-index-addBtn"></div></div>
                <div><div class="x-dropdown-options-and-add-input-index-cancelBtn"></div></div>`;
              const add=box.querySelector('[class$="-addBtn"]'), editInput=box.querySelector('input');
              if(field==='是否有钢圈')editInput.value='无钢圈';
              if(field==='图案')add.remove();
              add.onclick=()=>{
                events.push('确认'+editInput.value);
                if(field==='风格')return;
                label.textContent=editInput.value;box.remove();show(false);
              };
              box.querySelector('[class$="-cancelBtn"]').onclick=()=>{events.push('取消'+field);box.remove()};
            }
            if(field==='是否有钢圈')edit();else box.querySelector('a').onclick=edit;
          }''')
        data = {'其他属性':{'是否有钢圈':'无钢圈','功能':'透气','图案':'条纹','风格':'简约','产地':'中国大陆'}}
        with patch.object(worker, 'emit'):
            result = worker.run_jst_attribute({'_attributes':data,'_attribute':'其他属性','timeout':'2'})
        self.assertIn('已新建 是否有钢圈：无钢圈；功能：透气', result)
        self.assertIn('图案：条纹（未识别新建对钩）', result)
        self.assertIn('风格：简约（未确认新建结果）', result)
        self.assertEqual(self.page.run_js('return window.events'),
                         ['确认无钢圈','确认透气','取消图案','确认简约','取消风格'])
        self.assertEqual(self.page.run_js('return [...document.querySelectorAll(".ant-select-selection-item")].map(e=>e.textContent)'),
                         ['无钢圈','透气','原值','原值','中国大陆'])
        self.assertEqual(self.page.run_js('return window.n+document.querySelectorAll("[aria-expanded=true]").length'), 0)

    def test_title_clear_before_fill(self):
        self.html('<input id="title" value="原商品标题"><input id="short" value="短标题">')
        self.page.run_js('window.values=[];document.querySelector("#title").oninput=e=>window.values.push(e.target.value)')
        params = dict(selector='#title', text='表格商品标题', clear_first=True, verify_value=True, timeout='1')
        worker.run_web_input(params)
        self.assertEqual(self.page.run_js('return window.values'), ['', '表格商品标题'])
        self.assertEqual(self.page.run_js('return document.querySelector("#short").value'), '短标题')
        self.page.run_js('''window.values=[];document.querySelector('#title').oninput=function(){
          window.values.push(this.value);if(!this.value)setTimeout(()=>this.value='原商品标题',30)}''')
        with self.assertRaisesRegex(RuntimeError, '未确认输入框已清空'):
            worker.run_web_input(params)
        self.assertEqual(self.page.run_js('return window.values'), [''])
        with self.assertRaisesRegex(RuntimeError, '新内容为空'):
            worker.run_web_input(dict(params, text=''))
        self.assertEqual(self.page.run_js('return document.querySelector("#title").value'), '原商品标题')

    def test_title_waits_for_loaded_editor(self):
        self.html('<input id="title" value="外层标题"><iframe id="iframe-985" srcdoc="<body></body>"></iframe>')
        frame = self.page.get_frame('#iframe-985')
        frame.run_js('''window.values=[];
          document.body.oninput=e=>values.push([e.target.defaultValue,e.target.value]);
          setTimeout(()=>document.body.innerHTML='<input id="title" readonly value="加载中">',100);
          setTimeout(()=>document.querySelector('#title').readOnly=false,350);
          setTimeout(()=>document.body.innerHTML='<input id="title" value="原标题">',600)''')
        worker.run_web_input(dict(frame_css='iframe#iframe-985', selector='#title', text='新标题',
                                  clear_first=True, verify_value=True, timeout='4'))
        self.assertEqual(frame.run_js('return window.values'), [['原标题',''], ['原标题','新标题']])
        self.assertEqual(self.page.run_js('return document.querySelector("#title").value'), '外层标题')

    def test_title_recovers_after_late_reset(self):
        self.html('<div id="editor"><input id="title" value="原标题"></div>')
        self.page.run_js('''window.values=[];
          document.querySelector('#editor').oninput=e=>{
            values.push(e.target.value);
            if(values.length===2)setTimeout(()=>{
              e.target.remove();
              setTimeout(()=>document.querySelector('#editor').innerHTML='<input id="title" value="原标题">',250);
            },120);
          }''')
        worker.run_web_input(dict(selector='#title', text='新标题', clear_first=True, verify_value=True, timeout='5'))
        self.assertEqual(self.page.run_js('return window.values'), ['', '新标题', '', '新标题'])
        self.assertEqual(self.page.run_js('return document.querySelector("#title").value'), '新标题')

    def test_title_stops_on_conflict_or_timeout(self):
        params = dict(selector='#title', text='新标题', clear_first=True, verify_value=True, timeout='1')
        self.html('<input id="title" value="原标题" readonly>')
        with self.assertRaisesRegex(RuntimeError, '不可编辑'):
            worker.run_web_input(params)
        self.assertEqual(self.page.run_js('return document.querySelector("#title").value'), '原标题')
        self.html('<input id="title" value="原标题" oninput="window.n++;if(this.value)this.value=\'其他内容\'">')
        with self.assertRaisesRegex(RuntimeError, '内容不一致'):
            worker.run_web_input(params)
        self.assertEqual(self.page.run_js('return window.n'), 2)
        self.assertEqual(self.page.run_js('return document.querySelector("#title").value'), '其他内容')

    def test_scoped_filter(self):
        self.html('''<button id="btn" onclick="window.n++">外层</button>
            <iframe id="filters" srcdoc="<style>#clear{visibility:hidden}div:hover #clear{visibility:visible}</style>
            <div>状态<button id='clear' onmousedown='this.remove()'>×</button></div>
            <input id='item'><button id='btn' onclick='window.n=1'>搜索</button>"></iframe>''')
        opts = {'frame_css': 'iframe#filters', 'timeout': '2'}
        worker.run_web_hover(dict(opts, selector='div'))
        self.assertIn('消失', self.click(**opts, selector='#clear', verify_click='press_gone'))
        params = dict(opts, selector='#item', text='9876543210123456789', verify_value=True)
        worker.run_web_input(params)
        self.assertIn('点击事件', self.click(**opts))
        self.assertEqual(self.page.run_js('return window.n'), 0)
        frame = worker._web_page(opts)
        self.assertEqual(frame.run_js('return window.n'), 1)
        frame.run_js('document.querySelector("input").maxLength=5')
        with self.assertRaisesRegex(RuntimeError, '内容不一致'):
            worker.run_web_input(params)
        with self.assertRaisesRegex(RuntimeError, '子页面'):
            self.click(frame_css='iframe#missing')
        self.assertEqual(self.page.run_js('return window.n'), 0)

    def test_jst_shops(self):
        self.html('''<div role="dialog"><div class="ant-modal-title">上架到店铺</div>
          <div class="x-platform-choose-list-index-isActive"><div>抖音</div></div>
          <label><input type="checkbox">只看未铺货店铺</label>
          <div class="ant-checkbox-group x-storeList" onchange="document.querySelector('strong').textContent=this.querySelectorAll(':checked').length"></div>
          <div class="ant-modal-footer"><label><input type="checkbox">全选</label><strong>0</strong>
          <button onclick="window.n++">确定</button></div></div>''')
        self.page.run_js('''for(const name of ['甲奥莱店','甲内衣奥莱店','乙店']) {
          const label=document.createElement('label');label.className='ant-checkbox-wrapper';
          label.innerHTML='<input type="checkbox"><div class="x-store-index-name">'+name+'</div>';
          document.querySelector('.ant-checkbox-group').append(label);
        }''')
        def sync(*names):
            return worker.run_web_jst_shops({'_douyin_shops': list(names), 'timeout':'2'})

        def checked():
            return self.page.run_js("return [...document.querySelectorAll(':checked')].map(e=>e.closest('label').textContent)")

        with self.assertRaisesRegex(RuntimeError, '请选择|请在画布'):
            sync()
        with self.assertRaisesRegex(RuntimeError, '未找到'):
            sync('乙店', '甲')
        self.assertEqual(checked(), [])
        self.assertIn('2 家', sync('乙店', '甲内衣奥莱店'))
        self.assertEqual(checked(), ['甲内衣奥莱店', '乙店'])
        sync('乙店')
        sync('乙店')
        self.assertEqual(checked(), ['乙店'])
        self.page.run_js("document.querySelector('strong').textContent='2'")
        with self.assertRaisesRegex(RuntimeError, '已选总数'):
            sync('甲奥莱店')
        self.page.run_js("document.querySelector('[class*=store-index-name]').textContent='乙店'")
        with self.assertRaisesRegex(RuntimeError, '同名'):
            sync('乙店')
        self.assertEqual(checked(), ['乙店'])
        self.assertEqual(self.page.run_js('return window.n'), 0)

    def test_brand_lists_are_shop_specific(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><form id="douyin">
          <div id="douyin_brandList"></div><button type="button" onclick="window.n++">发布</button>
          </form></div>''')
        self.page.run_js('''for (const [i,shop] of ['乙店','甲店'].entries()) {
          const row = document.createElement('div');row.className='x-freight-item-index-row';
          row.innerHTML=`<span class="x-freight-item-index-name">${shop}</span><div class="ant-select">
            <div class="ant-select-selector"><input role="combobox" aria-controls="menu${i}"></div></div>`;
          document.getElementById('douyin_brandList').append(row);
          const popup=document.createElement('div');popup.className='ant-select-dropdown';popup.hidden=true;
          popup.innerHTML=`<div id="menu${i}"></div><div class="ant-select-item-option" brandname="${shop}首项">${shop}首项</div>
            <div class="ant-select-item-option">次项</div>`;document.body.append(popup);
          const input=row.querySelector('input');
          row.querySelector('.ant-select-selector').onmousedown=()=>{input.setAttribute('aria-expanded','true');popup.hidden=false};
          popup.onclick=e=>{const span=document.createElement('span');span.className='ant-select-selection-item';
            span.textContent=e.target.textContent;row.querySelector('.ant-select').append(span);
            popup.hidden=true;input.setAttribute('aria-expanded','false')};
        }''')
        opts = {'timeout':'1','_douyin_shops':['甲店','乙店']}
        with self.assertRaisesRegex(RuntimeError, '不一致'):
            worker.run_web_jst_brands(dict(opts, _douyin_shops=['甲店']))
        result = worker.run_web_jst_brands(opts)
        self.assertIn('甲店：甲店首项', result)
        self.assertIn('乙店：乙店首项', result)
        self.assertEqual(self.page.run_js('return window.n'), 0)

    def test_jst_confirm_only_after_shop_check(self):
        self.html('''<button onclick="window.n+=10">确定</button>
          <div role="dialog"><div class="ant-modal-title">上架到店铺</div>
          <div class="x-platform-choose-list-index-isActive"><div>抖音</div></div>
          <div class="ant-checkbox-group x-storeList">
          <label class="ant-checkbox-wrapper"><input type="checkbox" checked><div class="x-store-index-name">甲店</div></label>
          <label class="ant-checkbox-wrapper"><input type="checkbox"><div class="x-store-index-name">乙店</div></label></div>
          <div class="ant-modal-footer"><strong>1</strong><button onclick="window.n+=10">取消</button>
          <button id="confirm" onclick="window.n++">确 定</button></div></div>''')
        with self.assertRaisesRegex(RuntimeError, '不一致'):
            worker.run_web_jst_confirm({'_douyin_shops':['乙店'], 'timeout':'1'})
        self.assertTrue(self.page.run_js('return document.querySelector("input").checked'))
        flow = {'douyinShops':['甲店'], 'blocks':[
            {'action':'web_jst_shops', 'params':{'timeout':'2'}},
            {'action':'web_jst_confirm', 'params':{'timeout':'1', '__retries__':'2'}}]}
        path = self.folder / 'confirm-test.json'
        path.write_text(json.dumps(flow), encoding='utf8')
        def run(start):
            with patch.object(sys, 'argv', ['worker', str(path), '', str(start)]), patch.object(worker, 'emit'):
                return worker.main()
        self.assertEqual(run(1), 1)
        self.assertEqual(self.page.run_js('return window.n'), 0)
        self.assertEqual(run(0), 1)  # 弹窗未关，不能重复提交
        self.assertEqual(self.page.run_js('return window.n'), 1)
        self.page.run_js('document.querySelector("#confirm").onclick=function(){window.n++; this.closest("[role=dialog]").remove()}')
        self.assertEqual(run(0), 0)
        self.assertEqual(self.page.run_js('return window.n'), 2)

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
