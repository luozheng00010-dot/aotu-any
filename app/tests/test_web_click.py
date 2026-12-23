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

    def test_jst_sku(self):
        from PIL import Image
        self.html('<iframe id="iframe-985" srcdoc="<body></body>"></iframe>')
        frame = self.page.get_frame('#iframe-985')
        frame.run_js('''document.body.innerHTML=`<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"><div class="ant-form-item"><span class="categoryPropertyContainer">货号</span>
          <input class="ant-input" value="A1"></div></div></div></div>`;
          window.logs=[];
          for(const [g,name] of ['颜色分类','尺码大小'].entries()){
            const group=document.createElement('div');group.className='x-sku-item-index-skuItemWrap';
            document.querySelector('#douyin').append(group);
            group.innerHTML=`<textarea placeholder="请输入">${name}</textarea><ul></ul><button>添加规格值</button>`;
            function add(value){
              const li=document.createElement('li'), i=group.querySelectorAll('li').length;
              li.innerHTML=`<div id="douyin_goodsSku_${g}_value_${i}_name"><textarea placeholder="请输入或选择">${value}</textarea></div><textarea placeholder="备注">原备注</textarea>`;
              group.querySelector('ul').append(li);
              const t=li.querySelector('textarea');t.oninput=()=>logs.push(t.value);
              if(g)return;
              const local=()=>{li.insertAdjacentHTML('beforeend','<div class="antd-pro-components-uploader-btn-container"><input type="file" hidden></div>');
                li.querySelector('input').onchange=e=>{logs.push(t.value+':'+e.target.files[0].name);e.target.parentElement.remove();picture()}};
              function picture(){li.insertAdjacentHTML('beforeend','<div class="antd-pro-components-uploader-preview-container"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="><div class="antd-pro-components-uploader-preview-delete"><span aria-label="close-circle"></span></div></div>');
                li.querySelector('span').onclick=e=>{logs.push('删除'+t.value);e.target.parentElement.parentElement.remove();local()}}
              if(!i)picture();else local();
            }
            add(g?'95E':'薄荷绿');group.querySelector('button').onclick=()=>add('');
          }''')
        sku = dict(colors=['黑色','天空灰'],sizes=['M','XL'],pictures={},records=[])
        for color in sku['colors']:
            source = self.folder / (color+'.png')
            Image.new('RGB',(600,600)).save(source)
            sku['pictures'][color]=worker.listing_images('SKU图片路径',str(source))
        opts = dict(_sku=sku, _number='A1', frame_css='#iframe-985', timeout='3')
        with self.assertRaisesRegex(RuntimeError,'货号'):
            worker.run_jst_sku(dict(opts,_sku_action='jst_sku_clear',_number='B2'))
        for action in ('jst_sku_clear','jst_sku_rows','jst_sku_colors','jst_sku_sizes','jst_sku_pictures'):
            worker.run_jst_sku(dict(opts,_sku_action=action))
        self.assertEqual(frame.run_js('return window.logs'),['删除薄荷绿','黑色','天空灰','M','XL','黑色:黑色.png','天空灰:天空灰.png'])
        self.assertEqual(frame.run_js('return [...document.querySelectorAll("textarea[placeholder=备注]")].map(e=>e.value)'),['原备注']*4)

    def test_jst_service(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"><div class="ant-form-item"><span class="categoryPropertyContainer">货号</span><input class="ant-input" value="A1"></div></div>
          <div class="ant-form-item" id="shipping"><label title="运费模板">运费模板</label></div>
          <div class="ant-form-item"><label title="上架设置">上架设置</label><label><input type="radio" name="mode" checked>立即上架</label><label><input id="draft" type="radio" name="mode">放入草稿箱</label></div>
          <div class="ant-form-item"><label title="尺码表">尺码表</label><label><input id="item" type="radio">商品尺码表</label>
          <table hidden id="chart"><tr><td>M</td><td class="ant-select"><div class="ant-select-selector"><input id="douyin_sizeSetting_detailList_0_罩杯"></div></td></tr></table></div>
          </div></div><div hidden id="cupsMenu" class="bar-cup-input-index-drowdown">
          <div class="bar-cup-input-index-groups"><div class="groupActive">美码标准</div><div>国际标准</div></div>
          <div id="choices"></div><form><input placeholder="输入自定义罩杯"><button type="button">添 加</button></form></div>''')
        self.page.run_js('''window.freightInputs=0;window.scrolledShops=[];
        for(const [i,name] of ['乙','甲'].entries()){
          const row=document.createElement('div');row.id=`douyin_shopShelvesFreights_${i}_data`;
          row.innerHTML=`<span>${name}</span><div class="ant-select"><div class="ant-select-selector"><input role="combobox" aria-controls="list${i}"></div><div class="ant-select-dropdown" hidden><div id="list${i}"></div></div></div>`;
          shipping.append(row);const popup=row.querySelector('.ant-select-dropdown'),input=row.querySelector('input');
          input.parentElement.onmousedown=()=>{popup.hidden=false;input.setAttribute('aria-expanded','true')};
          input.oninput=()=>window.freightInputs++;
          const holder=document.createElement('div');holder.className='rc-virtual-list-holder';
          holder.style.cssText='height:80px;overflow:auto';popup.append(holder);
          holder.innerHTML='<div class="ant-select-item-option" style="height:320px">包邮-其他</div>';
          holder.onscroll=()=>{
            if(holder.scrollTop<180)return;
            holder.onscroll=null;scrolledShops.push(name);
            setTimeout(()=>['包邮','加15元'].forEach(label=>{
            const opt=document.createElement('div');opt.className='ant-select-item-option';opt.textContent=label;holder.append(opt);
            opt.onclick=()=>{input.setAttribute('aria-expanded','false');popup.hidden=true;input.parentElement.insertAdjacentHTML('beforeend',`<span class="ant-select-selection-item">${label}</span>`)};
            }),350);
          }
        }
        item.onchange=()=>chart.hidden=false;
        const field=chart.querySelector('input'),groups=[...cupsMenu.firstElementChild.children];
        field.parentElement.onmousedown=()=>{cupsMenu.hidden=!cupsMenu.hidden;field.setAttribute('aria-expanded',String(!cupsMenu.hidden))};
        window.eventsSeen=[];
        function add(v){const label=document.createElement('label');label.className='ant-checkbox-wrapper';label.innerHTML=`<input type="checkbox">${v}`;choices.append(label);
          label.firstChild.onchange=()=>{eventsSeen.push('勾'+v);field.parentElement.insertAdjacentHTML('beforeend',`<span class="ant-select-selection-item">${v}</span>`)};}
        groups.forEach((g,i)=>g.onclick=()=>{groups.forEach(e=>e.className='');g.className='groupActive';choices.replaceChildren();add(i?'75B':'75A')});groups[0].click();
        cupsMenu.querySelector('button').onclick=()=>{const el=cupsMenu.querySelector('form input');eventsSeen.push('加'+el.value);add(el.value);el.value=''}''')
        sku = dict(colors=[], sizes=['M'], freight=[dict(name='甲',value='包邮'),dict(name='乙',value='加15元')],
                   cups=[dict(size='M', targets=['75A','75B','75C'])])
        for action in ('jst_freight', 'jst_draft', 'jst_chart', 'jst_cups', 'jst_cups'):
            worker.run_jst_sku(dict(_sku=sku, _number='A1', _sku_action=action, timeout='12'))
        self.assertEqual(self.page.run_js('return [...shipping.querySelectorAll(".ant-select-selection-item")].map(e=>e.textContent)'), ['加15元','包邮'])
        self.assertEqual(self.page.run_js('return [freightInputs,scrolledShops]'),[0,['甲','乙']])
        self.assertTrue(self.page.run_js('return draft.checked && item.checked'))
        self.assertEqual(self.page.run_js('return eventsSeen'), ['勾75A','勾75B','加75C','勾75C'])

    def test_publish_draft(self):
        from openpyxl import Workbook, load_workbook
        p = dict(_sku=dict(colors=[],sizes=[]), _number='A1', _sku_action='jst_publish_draft', timeout='2',
                 _listing={'row':2,'code':'A1'}, _shops=['甲店','乙店'])
        for mode in ('live','other','zero','none','partial','timeout'):
            p['_sheet'] = str(self.folder / (mode+'.xlsx'))
            book=Workbook(); book.active.title='抖音'
            book.active.append(['商品编号','商品状态']);book.active.append(['A1']);book.active.append(['A2','保留'])
            book.save(p['_sheet']);book.close()
            self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
              <div id="douyin_newProductFormat"><div class="ant-form-item"><span class="categoryPropertyContainer">货号</span><input class="ant-input" value="A1"></div></div>
              <div class="ant-form-item"><label title="上架设置">上架设置</label><label><input type="radio" name="saleType" value="1" checked>放入草稿箱</label></div>
              </div><button class="ant-btn-primary">发 布</button></div>
              <div class="ant-modal" hidden><div class="ant-modal-body">当前商品库存为0，铺货到平台后可能导致下架，请修改。</div><button>返回修改</button><button id="go">继 续</button></div>''')
            self.page.run_js('''const mode=arguments[0],modal=document.querySelector('.ant-modal');
              if(mode==='live')document.querySelector('[name=saleType]').checked=false;
              if(mode==='other')modal.firstElementChild.textContent='确认立即上架？';
              window.finishClicks=[];
              function finish(){
                modal.hidden=true;goodsReleaseDrawer.hidden=true;
                if(mode!=='timeout')setTimeout(()=>{
                  const result=document.createElement('div');result.className='ant-modal';document.body.append(result);
                  result.innerHTML=`<div class="release-success-modal-index-result">上架完成<div class="release-success-modal-index-count">总数： 2款 成功： ${mode==='partial'?1:2}款 失败： ${mode==='partial'?1:0}款</div></div><button>确 认</button>`;
                  result.querySelector('button').onclick=()=>{
                    finishClicks.push('确认');result.remove();
                    if(mode==='none')return;
                    setTimeout(()=>{
                      modal.innerHTML='该店铺商品在系统中已存在对应平台资料，请选择处理方式：更新已存在平台资料 新建平台资料<button>取 消</button><button>确 定</button>';
                      modal.hidden=false;
                      modal.onclick=e=>{finishClicks.push(e.target.textContent);modal.hidden=true};
                    },350);
                  };
                },400);
              }
              document.querySelector('.ant-btn-primary').onclick=()=>{window.n++;if(mode==='none')finish();else modal.hidden=false};
              go.onclick=()=>{window.n+=10;finish()}''',mode)
            if mode in ('live','other'):
                with self.assertRaisesRegex(RuntimeError,'草稿箱|其他提示'):
                    worker.run_jst_sku(p)
            elif mode in ('partial','timeout'):
                with self.assertRaisesRegex(RuntimeError,'上架超时'):
                    worker.run_jst_sku(p)
            else:
                self.assertIn('已上架',worker.run_jst_sku(p))
            self.assertEqual(self.page.run_js('return window.n'),dict(live=0,other=1,none=1).get(mode,11))
            expected={'zero':['确认','取 消'],'partial':['确认','取 消'],'none':['确认']}
            self.assertEqual(self.page.run_js('return window.finishClicks'),expected.get(mode,[]))
            book=load_workbook(p['_sheet'],read_only=True)
            value=book.active['B2'].value
            self.assertEqual(book.active['B3'].value,'保留');book.close()
            if mode in ('live','other'):
                self.assertIsNone(value)
            else:
                status='上架超时' if mode in ('partial','timeout') else '已上架'
                self.assertRegex(value,status+r' \d{4}-\d\d-\d\d \d\d:\d\d:\d\d 甲店、乙店$')

    def test_jst_details(self):
        self.html('''<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"><div class="ant-form-item"><span class="categoryPropertyContainer">货号</span>
          <input class="ant-input" value="A1"></div></div><div id="douyin_goodsSkuDetail" class="ant-table">
          <table><tr><th>尺码大小</th><th>颜色分类</th><th>单价</th><th>零售价</th><th>商家编码</th><th>库存</th></tr></table>
          <div class="ant-table-body" style="height:200px;overflow:auto"><div style="height:640px;position:relative"></div></div>
          </div></div></div>''')
        records = [{'颜色':c,'尺码':s,'价格':'129' if c=='天空灰' else '69.50','商家编码':f'00{i}'}
                   for i,(c,s) in enumerate((c,s) for c in ['黑色','粉底液','香槟色','天空灰'] for s in ['M','L','XL','XXL'])]
        self.page.run_js('''const body=document.querySelector('.ant-table-body');
          window.data=JSON.parse(arguments[0]).reverse().map(r=>[r.尺码,r.颜色,'119.9','零售价','旧编码','']);
          window.render=()=>{
            const start=Math.floor(body.scrollTop/40);body.firstChild.innerHTML='';
            for(let i=start;i<Math.min(start+(window.batchSize||6),data.length);i++){
              const row=document.createElement('div');row.className='virtual-table-index-trWrap';
              row.style.cssText=`position:absolute;top:${i*40}px;display:flex`;
              const prefix=`douyin_goodsSkuDetail_${i}_`;
              for(const [col,key] of ['','','price','','itemNo','quantity'].entries()){
                const cell=document.createElement('div');row.append(cell);
                if(!key){cell.textContent=data[i][col];continue}
                if(key==='itemNo')cell.innerHTML=`<input hidden id="${prefix}realItemNo" oninput="window.n++">`;
                const el=document.createElement('input');cell.append(el);el.id=prefix+key;el.value=data[i][col];
                el.oninput=()=>{data[i][col]=el.value;window.afterWrite?.(i)};
              }body.firstChild.append(row);
            }};body.onscroll=render;render()''',json.dumps(records))
        sku = dict(colors=[],sizes=[],records=records)
        p = dict(_sku=sku,_sku_action='jst_sku_details',_number='A1',timeout='20')
        self.page.run_js('window.lastRow=data.pop();render()')
        with self.assertRaisesRegex(RuntimeError,'页面缺少规格'):
            worker.run_jst_sku(p)
        self.page.run_js('data.push(data[0]);render()')
        with self.assertRaisesRegex(RuntimeError,'页面规格重复'):
            worker.run_jst_sku(p)
        self.assertTrue(self.page.run_js("return data.every(r=>r[2]==='119.9' && r[4]==='旧编码' && !r[5])"))
        # 第35步刚结束时无表，随后新旧表短暂共存，最后的表分阶段启用。
        self.page.run_js('''data[15]=window.lastRow;render();
          const table=document.querySelector('#douyin_goodsSkuDetail'), old=table.cloneNode(true);
          const drawer=document.createElement('div'), root=document.querySelector('#douyin');
          drawer.className='ant-drawer-body';drawer.style.cssText='height:350px;overflow:auto';
          root.before(drawer);drawer.append(root);
          table.insertAdjacentHTML('beforebegin','<div style="height:1200px"></div><label>规格明细</label>');
          table.hidden=true;
          drawer.onscroll=()=>{
            if(drawer.scrollTop<850)return;
            drawer.onscroll=null;
            setTimeout(()=>{table.hidden=false;table.after(old)},300);
            setTimeout(()=>{old.remove();table.querySelector('input[id$=_price]').disabled=true},650);
            setTimeout(()=>{table.querySelector('input[id$=_price]').disabled=false},950);
          };
          window.writePositions=new Set();
          table.oninput=()=>writePositions.add(table.querySelector('.ant-table-body').scrollTop)''')
        self.assertIn('16 行',worker.run_jst_sku(p))
        self.assertTrue(self.page.run_js('return writePositions.size>1 && document.querySelector(".ant-drawer-body").scrollTop>850'))
        self.assertEqual(self.page.run_js('return window.data'),[[r['尺码'],r['颜色'],r['价格'],'零售价',r['商家编码'],'0'] for r in reversed(records)])
        self.assertEqual(self.page.run_js('return window.n'),0)
        # 模拟填写第14行时自动滚到底，末两行在滚动事件后延迟挂载。
        self.page.run_js('''const body=document.querySelector('.ant-table-body');
          body.style.height='520px'; body.scrollTop=0;
          data.reverse().forEach(r=>r[5]='');
          let timer;
          window.batchSize=14;
          window.afterWrite=i=>{window.n++;if(i===13)body.scrollTop=120};
          body.onscroll=()=>{clearTimeout(timer);timer=setTimeout(render,body.scrollTop?550:20)};
          render()''')
        self.assertIn('16 行',worker.run_jst_sku(p))
        self.assertTrue(self.page.run_js("return data.every(r=>r[5]==='0') && window.n===16"))

    def test_jst_listing_images(self):
        from PIL import Image
        self.html('<iframe id="iframe-985" srcdoc="<body></body>"></iframe>')
        frame = self.page.get_frame('#iframe-985')
        frame.run_js('''document.body.innerHTML=`<div id="goodsReleaseDrawer" class="ant-drawer-open"><div id="douyin">
          <div id="douyin_newProductFormat"><div class="ant-form-item"><span class="categoryPropertyContainer">货号</span>
          <input class="ant-input" value="A1"></div></div></div></div>`;
          window.logs=[];window.deleted=[];
          for(const [key,label] of [['newProductFormat_34_pics','水洗标/吊牌图'],['mainSpareImage','主图'],
            ['mainImageThreeFour','3:4主图'],['whiteGroundImage','白底图'],['description','商品详情']]) {
            const id='douyin_'+key;
            document.getElementById('douyin').insertAdjacentHTML('beforeend',`<label for="${id}">${label}</label>
              <div id="${id}" style="min-height:20px"><div class="antd-pro-components-uploader-btn-container">
              <input hidden type="file" multiple></div></div>`);
            const area=document.getElementById(id);
            function preview(){
              const box=document.createElement('div');box.className='antd-pro-components-uploader-preview-container';
              box.innerHTML=`<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
                <div class="antd-pro-components-uploader-preview-delete"><span aria-label="close-circle"></span></div>`;
              box.onmouseover=()=>box.querySelector('span').onclick=()=>{deleted.push(label);box.remove()};area.append(box);
            }
            if(label==='主图'||label==='商品详情'){preview();preview()}
            area.querySelector('input').onchange=e=>{
              const names=[...e.target.files].map(f=>f.name);logs.push([label,names]);setTimeout(()=>names.forEach(preview),100);
            };
          }''')
        for (action, (column,label,replace)), count in zip(worker.JST_IMAGE_ACTIONS.items(), [1,5,5,1,27]):
            folder = self.folder / action
            folder.mkdir()
            for i in range(count,0,-1):
                Image.new('RGB', (375,500) if column=='主图3:4' else (600,600)).save(folder / f'{i}.jpg')
            files = worker.listing_images(column, str(folder))
            p = dict(_image_action=action, _images={column:files}, _number='A1', frame_css='#iframe-985', timeout='8')
            if replace:
                with self.assertRaisesRegex(RuntimeError,'货号'):
                    worker.run_jst_image(dict(p,_number='B2'))
            self.assertIn(f'已核对 {count} 张',worker.run_jst_image(p))
            self.assertEqual(frame.run_js('return window.logs.at(-1)'),[label,[f'{i}.jpg' for i in range(1,count+1)]])
            if column=='白底图':
                with self.assertRaisesRegex(RuntimeError,'已有图片'):
                    worker.run_jst_image(p)
        self.assertEqual(frame.run_js('return window.deleted'), ['主图','主图','商品详情','商品详情'])
        self.assertEqual(frame.run_js('return window.logs.length'),5)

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
