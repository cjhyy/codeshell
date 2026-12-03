import os, re, subprocess, sys, time
from pathlib import Path
from xml.etree import ElementTree as ET
out=Path(os.environ['SHOT_DIR'])
def adb(*args,quiet=False):
    return subprocess.check_output(['adb',*args],stderr=subprocess.DEVNULL if quiet else None)
def find(text, exact=False):
    packages=[]
    for i in range(55):
        try:
            adb('shell','uiautomator','dump','/sdcard/window.xml',quiet=True)
            root=ET.fromstring(adb('exec-out','cat','/sdcard/window.xml'))
            nodes=list(root.iter('node'))
            packages=sorted({e.get('package','') for e in nodes})
            for e in nodes:
                if e.get('package') != 'com.cjhyy.codeshell.mobile':continue
                if any((s==text if exact else text in s) for s in (e.get('text',''),e.get('content-desc',''))):
                    points=[int(n) for n in re.findall(r'\d+',e.attrib['bounds'])]
                    if len(points)==4:return (str((points[0]+points[2])//2),str((points[1]+points[3])//2))
        except (subprocess.CalledProcessError,ET.ParseError):pass
        time.sleep(1)
    sys.exit('Missing expected Android control: '+text+'; visible packages: '+', '.join(packages))
def tap(text,exact=True):adb('shell','input','tap',*find(text,exact))
def capture(name):
    time.sleep(1)
    data=adb('exec-out','screencap','-p')
    assert data.startswith(b'\x89PNG')
    (out/('android-'+name+'.png')).write_bytes(data)
find('连接自己的电脑')
capture('01-connect')
tap('配对链接')
pair=Path(os.environ['PAIR_FILE']).read_text().strip()
assert re.fullmatch(r'http://127\.0\.0\.1:\d+/mobile/?\?pairing=[a-zA-Z0-9_-]{43}',pair)
adb('shell','input','text',pair,quiet=True)
adb('shell','input','keyevent','KEYCODE_ENTER')
find('整理发布清单')
capture('02-sessions')
tap('整理发布清单',False)
find('列一下这次发版要做的事')
capture('03-chat')
