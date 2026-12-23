import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from openpyxl import Workbook

spec = importlib.util.spec_from_file_location('worker', Path(__file__).resolve().parents[1] / 'src/action-editor-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class ListingRowTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = str(Path(folder.name) / '上架.xlsx')
        self.book = Workbook()
        self.sheet = self.book.create_sheet('抖音')
        self.sheet.append(['商品编码', '商品状态', '导购短标题', '商品标题', '货号'])
        self.sheet.append(['001', '已上架', '短甲', '长甲', '002'])
        self.sheet.append([None] * 5)
        self.sheet.append(['002', '  ', '短乙', '长乙', '001'])
        self.sheet.append(['003', None, '短丙', '长丙'])
        self.book.save(self.path)

    def test_stale_marker(self):
        path=Path(self.path)
        marker=path.with_name('~$'+path.name)
        marker.touch()
        target=worker.status_target(path,dict(row=4,code='002'),['店铺'])
        if worker.os.name=='nt':
            with path.open('rb'), self.assertRaisesRegex(RuntimeError,'占用'):
                worker.workbook_snapshot(path)
        worker.record_receipt(target,dict(total=1,success=1))
        self.assertTrue(marker.exists())
        self.assertEqual(worker.read_listing_row(self.path)['row'],5)

    def test_status_guard(self):
        with self.assertRaisesRegex(RuntimeError,'重复发布'):
            worker.status_target(self.path,dict(row=2,code='001'),['店铺'])
        with self.assertRaisesRegex(RuntimeError,'编号已变化'):
            worker.status_target(self.path,dict(row=4,code='003'),['店铺'])
        target=worker.status_target(self.path,dict(row=4,code='002'),['店铺'])
        self.sheet['B5']='其他改动';self.book.save(self.path)
        original=Path(self.path).read_bytes()
        with self.assertRaisesRegex(RuntimeError,'表格已变化'):
            worker.record_receipt(target,dict(total=2,success=2))
        self.assertEqual(original,Path(self.path).read_bytes())

    def test_batch_entry(self):
        import json, sys
        self.sheet['F1']='SKU图片路径'
        self.sheet['F4']=self.sheet['F5']='模拟路径'
        self.book.save(self.path)
        blocks=[dict(action='web_click',params={'listing_batch_start':i==12}) for i in range(13)]
        blocks.extend([dict(action='listing_row'),dict(action='jst_publish_draft')])
        flow=dict(listingSheet=self.path,blocks=blocks,douyinShops=['测试店'])
        source=Path(self.path).with_suffix('.json')
        source.write_text(json.dumps(flow),encoding='utf8')
        visits=[]
        def publish(p):
            row=p['_listing']
            visits.append((row['code'],worker.VARS['商品标题']))
            target=worker.status_target(self.path,row,p['_shops'])
            return worker.record_receipt(target,dict(total=1,success=int(row['row']==5)),lambda:'已确认',p['_batch'])
        with patch.object(sys,'argv',['worker',str(source)]),patch.object(worker,'emit') as events, \
                patch.object(worker,'listing_skus',return_value=dict(sizes=[],colors=[])), \
                patch.dict(worker.RUNNERS,web_click=lambda p:'模拟点击',jst_publish_draft=publish):
            self.assertEqual(worker.main(),0,events.call_args_list)
            starts=[c.args[0]['index'] for c in events.call_args_list if c.args[0]['type']=='block_start']
            self.assertEqual(starts,list(range(15))+[12,13,14])
            self.assertEqual(visits,[('002','长乙'),('003','长丙')])
            events.reset_mock()
            self.assertEqual(worker.main(),0)
            self.assertFalse(any(c.args[0]['type']=='block_start' for c in events.call_args_list))

    def test_pick_one_row(self):
        original = Path(self.path).read_bytes()
        self.assertEqual(worker.read_listing_row(self.path), {'row':4, 'code':'002', '商品标题':'长乙', '导购短标题':'短乙'})
        self.assertEqual(worker.read_listing_row(self.path, ' 001 ')['row'], 2)
        self.assertEqual(worker.read_listing_row(self.path, '003')['row'], 5)
        with self.assertRaisesRegex(RuntimeError, '未找到'):
            worker.read_listing_row(self.path, '01')
        self.assertEqual(original, Path(self.path).read_bytes())

    def test_stop_on_bad_input(self):
        self.sheet['A1'] = '商品编号'
        self.sheet['A5'] = '002'
        self.sheet['B4'] = self.sheet['B5'] = '已上架'
        self.book.save(self.path)
        with self.assertRaisesRegex(RuntimeError, '重复'):
            worker.read_listing_row(self.path, '002')
        with self.assertRaisesRegex(RuntimeError, '没有商品状态为空'):
            worker.read_listing_row(self.path)
        self.sheet['B4'] = self.sheet['C4'] = None
        self.book.save(self.path)
        with self.assertRaisesRegex(RuntimeError, '导购短标题'):
            worker.read_listing_row(self.path)

    def test_attributes_respect_explicit_sources(self):
        for i, (key, value) in enumerate([('商品编号','编号甲'), ('款式',None), ('款式','基础款'),
                ('面料','70%棉 30%锦纶'), ('里料','100%棉'), ('里料材质成分含量','禁止覆盖'),
                ('品牌','不可改'), ('罩杯面料','锦纶'), ('上市时间','  '), ('商品条形码',0)], 6):
            self.sheet.cell(1,i,key)
            self.sheet.cell(4,i,value)
        self.book.save(self.path)
        attrs = worker.read_listing_row(self.path, with_attributes=True)['attributes']
        self.assertEqual(attrs, {'面料材质':'70%棉 30%锦纶', '款式':'V型', '货号':'编号甲',
                                 '里料材质成分含量':'100%棉', '其他属性':{'罩杯面料':'锦纶','商品条形码':'0'}})
        self.sheet['G4']='背扣款'
        self.book.save(self.path)
        self.assertEqual(worker.read_listing_row(self.path, with_attributes=True)['attributes']['款式'],'背扣款')

    def test_sku_lock(self):
        from PIL import Image
        folder = Path(self.path).parent
        self.sheet['F1'], self.sheet['F4'] = 'SKU图片路径', str(folder)
        sub = self.book.create_sheet('商家编码')
        sub.append(['商品编号','颜色','尺码','商家编码','价格'])
        sub.append(['002','黑色','M','001',69])
        sub.append(['003','其他','M','002',99])
        sub.append(['002','黑色','L','003',69])
        sub.append(['002','灰色','M','004',129])
        self.book.save(self.path)
        for name in ('黑色','浅灰色'):
            Image.new('RGB',(600,600)).save(folder / (name+'.png'))
        flow = {'listingSheet':self.path, 'blocks':[{'action':'jst_sku_rows'}]}
        with self.assertRaisesRegex(RuntimeError,'灰色.*0张'):
            worker.prepare_listing(flow,0)
        Image.new('RGB',(600,600)).save(folder/'灰色.png')
        with patch.object(worker,'emit') as emit:
            sku = worker.prepare_listing(flow,0)['sku']
            self.assertEqual(sku['colors'], ['黑色','灰色'])
            self.assertEqual(sku['sizes'], ['M','L'])
            self.assertEqual([(r['商家编码'],r['价格']) for r in sku['records']], [('001','69'),('003','69'),('004','129')])
            flow['listingLock'] = emit.call_args.args[0]['lock']
            sub['E2']=88
            self.book.save(self.path)
            with self.assertRaisesRegex(RuntimeError,'不可续跑'):
                worker.prepare_listing(flow,31)
        Image.new('RGB',(600,600)).save(folder/'灰色.jpg')
        with self.assertRaisesRegex(RuntimeError,'灰色.*2张'):
            worker.prepare_listing(flow,0)

    def test_resume_cannot_switch_products(self):
        flow = {'listingSheet':self.path}
        with patch.object(worker, 'emit') as emit:
            worker.prepare_listing(flow, 0)
            flow['listingLock'] = emit.call_args.args[0]['lock']
            worker.prepare_listing(flow, 17)
            self.assertEqual(worker.substitute('{{var:商品标题}}/{{var:导购短标题}}', None), '长乙/短乙')
            self.sheet['B4'] = '已上架'
            self.book.save(self.path)
            with self.assertRaisesRegex(RuntimeError, '不可续跑'):
                worker.prepare_listing(flow, 17)


if __name__ == '__main__':
    unittest.main(verbosity=2)
