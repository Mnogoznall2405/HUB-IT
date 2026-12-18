import unittest
from decision import decide, MSI, TARGET_EXE

HOSTS = ['LAB-'+str(i) for i in range(5)]

def fixture(count=0):
    base={'captured':100,'bindings':{}}
    snap={'observed':1000,'pilot_ok':True,'rows':[]}
    receipts={}
    for i,host in enumerate(HOSTS):
        pin={'binding':str(i)*64,'anchor':str(i+1)*64}
        base['bindings'][host]=pin
        row=dict(pin,host=host,healthy=True,bound=True,scan_version='1.4.26',inventory_version='1.4.26',source_ok=True,enrolled=False)
        if i<count:
            row.update(scan_version='1.4.37',inventory_version='1.4.37',enrolled=True,identity_ok=True,identity='f'*64,delivery='ack',ack=900,scan=910,seen=920,full=880)
            receipts[host]=dict(pin,host=host,msi=MSI,exe=TARGET_EXE,started=200+i*100,finished=230+i*100,identity='f'*64,exit=0,task_ok=True)
        snap['rows'].append(row)
    return base,snap,receipts

class Wave(unittest.TestCase):
    def test_sequence(self):
        for n in range(6):
            result=decide(HOSTS,*fixture(n))
            self.assertEqual(result['next_host'],HOSTS[n] if n<5 else None)
            self.assertEqual(result['complete'],n==5)
            self.assertIsNone(result['hold'])

    def test_holds(self):
        for key,val in [('binding','a'*64),('anchor','0'*64),('healthy',False),('healthy',None),('bound',False),('ack',850),('ack',None),('full',229),('seen',880),('scan',9999),('last_failure',220),('identity_ok',False),('identity','a'*64),('delivery','stale'),('scan_version','1.4.26')]:
            with self.subTest(key=key):
                b,s,r=fixture(1);s['rows'][0][key]=val
                self.assertIsNone(decide(HOSTS,b,s,r)['next_host'])

    def test_receipts(self):
        for key,val in [('exit',3010),('exit',False),('task_ok',False),('msi','bad'),('exe','x'),('host','OTHER'),('started',100),('finished',9999)]:
            b,s,r=fixture(1);r[HOSTS[0]][key]=val
            self.assertIsNone(decide(HOSTS,b,s,r)['next_host'])
        b,s,r=fixture(1)
        self.assertIsNone(decide(HOSTS,b,s,{})['next_host'])
        b,s,r=fixture(2);r[HOSTS[1]]['started']=225
        self.assertEqual(decide(HOSTS,b,s,r)['hold'],'OVERLAPPING_INSTALLS')

    def test_preserve_wave(self):
        b,s,r=fixture(0);s['rows'].pop();self.assertIsNone(decide(HOSTS,b,s,r)['next_host'])
        b,s,r=fixture(0);s['rows'].append(s['rows'][1]);self.assertIsNone(decide(HOSTS,b,s,r)['next_host'])
        b,s,r=fixture(0);s['pilot_ok']=False;self.assertEqual(decide(HOSTS,b,s,r)['hold'],'PILOT')
        b,s,r=fixture(2);s['rows'][0]=fixture(0)[1]['rows'][0];del r[HOSTS[0]]
        self.assertEqual(decide(HOSTS,b,s,r)['hold'],'OUT_OF_ORDER')

if __name__=='__main__':unittest.main()